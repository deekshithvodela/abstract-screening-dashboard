#!/usr/bin/env python3
"""Deterministic, non-destructive team roster enrichment generator.

Reads a Central Dashboard delegate registrations CSV and the authoritative
Kriti 2027 workbook (.xlsx) without external dependencies (stdlib zipfile + xml),
reconciles each active (email, event) registration strictly against its event
sheet and the `Teams` sheet, and writes:
  1. supabase/migrations/0028_backfill_kriti_delegate_teams.sql (UPDATE-only)
  2. output/team_enrichment/team_enrichment_matched.csv
  3. output/team_enrichment/team_enrichment_unmatched_and_solo.csv
"""

from __future__ import annotations

import argparse
import csv
import json
import sys
import xml.etree.ElementTree as ET
import zipfile
from collections import defaultdict
from pathlib import Path
from typing import Any

TEAM_EVENT_TO_SHEET: dict[str, str] = {
    "Debate": "Debate",
    "Hackathon": "Hackathon",
    "MedTech Expo": "MedTech Expo",
    "Symposium": "Symposium",
    "UG Paper Presentation": "UG Paper Presentation",
    "UG Poster: Case Presentation": "UG Poster - Case Presentation",
    "UG Poster: Infographics": "UG Poster - Infographics",
}

NON_TEAM_EVENTS: set[str] = {
    "PG Paper Presentation",
    "PG Poster Presentation",
}


def read_xlsx_sheets(path: Path) -> dict[str, list[list[str]]]:
    """Parse an XLSX workbook into {sheet_name: rows} using Python stdlib only."""
    ns = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    rel_attr = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    t_tag = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"

    with zipfile.ZipFile(path) as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root.findall("s:si", ns):
                shared.append("".join(el.text or "" for el in si.iter(t_tag)))

        wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
        rels_xml = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
        rel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in rels_xml}

        sheets: dict[str, list[list[str]]] = {}
        for sh in wb_xml.findall(".//s:sheet", ns):
            name = sh.attrib["name"]
            rid = sh.attrib[rel_attr]
            target = "xl/" + rel_map[rid].lstrip("/")
            if target.startswith("xl/xl/"):
                target = target[3:]
            ws_xml = ET.fromstring(zf.read(target))

            rows: list[list[str]] = []
            for row_el in ws_xml.findall(".//s:sheetData/s:row", ns):
                row_vals: dict[int, str] = {}
                max_col = -1
                for cell in row_el.findall("s:c", ns):
                    ref = cell.attrib.get("r", "")
                    col_letters = "".join(ch for ch in ref if ch.isalpha())
                    col_idx = 0
                    for ch in col_letters:
                        col_idx = col_idx * 26 + (ord(ch.upper()) - ord("A") + 1)
                    col_idx -= 1

                    cell_type = cell.attrib.get("t", "")
                    v_el = cell.find("s:v", ns)
                    is_el = cell.find("s:is", ns)
                    val = ""
                    if cell_type == "s" and v_el is not None and v_el.text is not None:
                        val = shared[int(v_el.text)]
                    elif cell_type == "inlineStr" and is_el is not None:
                        val = "".join(el.text or "" for el in is_el.iter(t_tag))
                    elif v_el is not None and v_el.text is not None:
                        val = v_el.text

                    row_vals[col_idx] = val
                    if col_idx > max_col:
                        max_col = col_idx
                if max_col >= 0:
                    rows.append([row_vals.get(i, "") for i in range(max_col + 1)])
            sheets[name] = rows
        return sheets


def sheet_to_dicts(rows: list[list[str]]) -> list[dict[str, str]]:
    if not rows:
        return []
    headers = rows[0]
    return [
        {headers[i]: (r[i].strip() if i < len(r) else "") for i in range(len(headers))}
        for r in rows[1:]
    ]


def sql_literal(val: str | None) -> str:
    if val is None:
        return "NULL"
    return "'" + val.replace("'", "''") + "'"


def normalize_college_key(value: str | None) -> str:
    if not value:
        return ""
    return " ".join(value.strip().lower().split())


def enrich_teams(csv_path: Path, xlsx_path: Path, out_dir: Path, migration_path: Path) -> dict[str, int]:
    sheets = read_xlsx_sheets(xlsx_path)

    teams_by_id: dict[str, dict[str, str]] = {}
    for row in sheet_to_dicts(sheets["Teams"]):
        tid = row.get("Team", "").strip()
        if tid:
            teams_by_id[tid] = row

    withdrawn_by_pair: dict[tuple[str, str], dict[str, str]] = {}
    for w in sheet_to_dicts(sheets.get("Withdrawn", [])):
        pair = (w.get("Event", "").strip(), w.get("Email", "").strip().lower())
        withdrawn_by_pair[pair] = w

    ev_email_map: dict[str, dict[str, list[dict[str, str]]]] = {}
    ev_name_map: dict[str, dict[str, list[dict[str, str]]]] = {}
    for ev, sheet_name in TEAM_EVENT_TO_SHEET.items():
        email_idx: dict[str, list[dict[str, str]]] = defaultdict(list)
        name_idx: dict[str, list[dict[str, str]]] = defaultdict(list)
        for row in sheet_to_dicts(sheets[sheet_name]):
            em = row.get("Email", "").strip().lower()
            nm = " ".join(row.get("Name", "").strip().lower().split())
            if em:
                email_idx[em].append(row)
            if nm:
                name_idx[nm].append(row)
        ev_email_map[ev] = email_idx
        ev_name_map[ev] = name_idx

    with csv_path.open(newline="", encoding="utf-8-sig") as f:
        csv_rows = list(csv.DictReader(f))

    matched_records: list[dict[str, Any]] = []
    unmatched_records: list[dict[str, str]] = []
    anomalies: list[str] = []

    for row in csv_rows:
        delegate_name = row["Delegate Name"].strip()
        email = row["Email"].strip().lower()
        event_name = row["Event"].strip()
        csv_college = row["College"].strip()
        finalist = row["Finalist"].strip()

        if event_name in NON_TEAM_EVENTS:
            unmatched_records.append({
                "Email": email,
                "Event": event_name,
                "Delegate Name": delegate_name,
                "Finalist": finalist,
                "Category": "non_team_event",
                "Note": "Non-team individual event; no team fields applicable.",
            })
            continue

        if event_name not in TEAM_EVENT_TO_SHEET:
            raise ValueError(f"Unknown event in CSV: {event_name!r}")

        matches = ev_email_map[event_name].get(email, [])
        if not matches:
            w = withdrawn_by_pair.get((event_name, email))
            note = (
                f"Listed in Withdrawn tab ({w.get('Ref', '')}, Entry={w.get('Entry', '')}); skipped cleanly."
                if w
                else "Not present in active event sheet; skipped cleanly."
            )
            unmatched_records.append({
                "Email": email,
                "Event": event_name,
                "Delegate Name": delegate_name,
                "Finalist": finalist,
                "Category": "withdrawn_or_unmatched",
                "Note": note,
            })
            continue

        if len(matches) != 1:
            raise ValueError(f"Ambiguous email matches ({len(matches)}) for {email} in {event_name}")

        ev_row = matches[0]
        team_id = ev_row.get("Team", "").strip()
        if not team_id:
            unmatched_records.append({
                "Email": email,
                "Event": event_name,
                "Delegate Name": delegate_name,
                "Finalist": finalist,
                "Category": "solo_no_team",
                "Note": f"Confirmed entry without Team ID in {TEAM_EVENT_TO_SHEET[event_name]} sheet.",
            })
            continue

        tinfo = teams_by_id.get(team_id)
        if not tinfo:
            raise ValueError(f"Team ID {team_id!r} not found in Teams tab for {email} ({event_name})")

        team_name = tinfo.get("Team name", "").strip() or ev_row.get("Team name", "").strip()
        captain_name = tinfo.get("Captain", "").strip()
        captain_norm = " ".join(captain_name.lower().split())
        team_role = "Captain" if " ".join(ev_row["Name"].strip().lower().split()) == captain_norm else (ev_row.get("Role", "").strip() or "Member")

        member_names = [m.strip() for m in tinfo.get("Members", "").split(";") if m.strip()]
        captain_entries: list[dict[str, Any]] = []
        other_entries: list[dict[str, Any]] = []
        seen_member_keys: set[str] = set()

        for m_name in member_names:
            m_norm = " ".join(m_name.lower().split())
            candidates = ev_name_map[event_name].get(m_norm, [])
            if len(candidates) != 1:
                raise ValueError(
                    f"Cannot uniquely resolve member {m_name!r} in {event_name} for {team_id}: found {len(candidates)}"
                )
            m_row = candidates[0]
            m_email = m_row["Email"].strip().lower()
            if m_email in seen_member_keys:
                continue
            seen_member_keys.add(m_email)

            role_in_team = "Captain" if m_norm == captain_norm else "Member"
            entry = {
                "full_name": m_row["Name"].strip(),
                "email": m_email,
                "college": m_row.get("College", "").strip() or None,
                "department": m_row.get("Department", "").strip() or None,
                "role": role_in_team,
            }
            if role_in_team == "Captain":
                captain_entries.append(entry)
            else:
                other_entries.append(entry)

        team_members = captain_entries + other_entries
        if not team_members:
            raise ValueError(f"Empty resolved team_members for {email} ({event_name}, {team_id})")

        # Identify distinct colleges across the team (case-insensitive)
        distinct_colleges_map: dict[str, str] = {}
        for mem in team_members:
            c = mem.get("college")
            ckey = normalize_college_key(c)
            if c and ckey and ckey not in distinct_colleges_map:
                distinct_colleges_map[ckey] = c
        distinct_colleges = list(distinct_colleges_map.values())
        is_intercollegiate = len(distinct_colleges) > 1

        if csv_college != (ev_row.get("College", "").strip()):
            anomalies.append(
                f"College difference for {email} ({event_name}): CSV={csv_college!r} vs XLSX={ev_row.get('College', '').strip()!r}"
            )
        if ev_row["Name"].strip().lower() != delegate_name.lower():
            anomalies.append(
                f"Name difference for {email} ({event_name}): CSV={delegate_name!r} vs XLSX={ev_row['Name']!r}"
            )

        matched_records.append({
            "email": email,
            "event_name": event_name,
            "delegate_name": delegate_name,
            "finalist": finalist,
            "team_id": team_id,
            "team_name": team_name,
            "team_role": team_role,
            "team_members": team_members,
            "intercollegiate": is_intercollegiate,
            "distinct_colleges": distinct_colleges,
        })

    # Assert strict 100% row accounting
    if len(matched_records) + len(unmatched_records) != len(csv_rows):
        raise AssertionError("Row accounting mismatch!")

    out_dir.mkdir(parents=True, exist_ok=True)
    matched_csv = out_dir / "team_enrichment_matched.csv"
    with matched_csv.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow([
            "Email",
            "Event",
            "Delegate Name",
            "Finalist",
            "Team ID",
            "Team Name",
            "Team Role",
            "Team Size",
            "Intercollegiate",
            "Distinct Colleges",
            "Team Members Summary",
            "Team Members JSON",
        ])
        for rec in matched_records:
            summary = " | ".join(
                f"{m['full_name']} <{m['email']}> [{m['role']}]"
                + (f" ({m['college']})" if m.get("college") else "")
                for m in rec["team_members"]
            )
            writer.writerow([
                rec["email"],
                rec["event_name"],
                rec["delegate_name"],
                rec["finalist"],
                rec["team_id"],
                rec["team_name"],
                rec["team_role"],
                len(rec["team_members"]),
                "Yes" if rec["intercollegiate"] else "No",
                "; ".join(rec["distinct_colleges"]),
                summary,
                json.dumps(rec["team_members"], ensure_ascii=False),
            ])

    unmatched_csv = out_dir / "team_enrichment_unmatched_and_solo.csv"
    with unmatched_csv.open("w", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        writer.writerow(["Email", "Event", "Delegate Name", "Finalist", "Category", "Note"])
        for u in unmatched_records:
            writer.writerow([
                u["Email"],
                u["Event"],
                u["Delegate Name"],
                u["Finalist"],
                u["Category"],
                u["Note"],
            ])

    # Build idempotent, strictly UPDATE-only migration SQL
    migration_path.parent.mkdir(parents=True, exist_ok=True)
    value_lines = []
    for rec in matched_records:
        members_json = json.dumps(rec["team_members"], ensure_ascii=False)
        value_lines.append(
            f"    ({sql_literal(rec['email'])}, {sql_literal(rec['event_name'])}, "
            f"{sql_literal(rec['team_id'])}, {sql_literal(rec['team_name'])}, "
            f"{sql_literal(rec['team_role'])}, {sql_literal(members_json)}::jsonb)"
        )

    sql_body = f"""-- =====================================================================
-- Central Platform - Kriti 2027 Team Roster Backfill (Migration 0028)
-- Authoritative non-destructive enrichment for existing active delegate
-- registrations only. Updates ONLY team_id, team_name, team_role, and
-- team_members on matched (email, event) pairs; never inserts new delegates
-- and never alters profiles, finalists, submissions, or evaluations.
-- =====================================================================

WITH team_payload(email, event_name, team_id, team_name, team_role, team_members) AS (
  VALUES
{",\n".join(value_lines)}
),
updated_regs AS (
  UPDATE public.event_registrations AS er
  SET
    team_id = tp.team_id,
    team_name = tp.team_name,
    team_role = tp.team_role,
    team_members = tp.team_members
  FROM team_payload AS tp
  JOIN public.profiles AS p
    ON lower(trim(p.email)) = lower(trim(tp.email))
  JOIN public.events AS ev
    ON lower(trim(ev.name)) = lower(trim(tp.event_name))
  WHERE er.profile_id = p.id
    AND er.event_id = ev.id
    AND er.status = 'active'
  RETURNING er.id
)
INSERT INTO public.audit_logs (actor_profile_id, action, entity_type, metadata)
SELECT
  NULL,
  'backfill_kriti_delegate_teams',
  'event_registrations',
  jsonb_build_object(
    'source_workbook', 'kriti-2027-2026-12-29.xlsx',
    'payload_rows', {len(matched_records)},
    'updated_rows', (SELECT count(*) FROM updated_regs)
  );
"""
    migration_path.write_text(sql_body, encoding="utf-8")

    return {
        "total_csv": len(csv_rows),
        "matched_with_team": len(matched_records),
        "intercollegiate_rows": sum(1 for r in matched_records if r["intercollegiate"]),
        "solo_no_team": sum(1 for u in unmatched_records if u["Category"] == "solo_no_team"),
        "non_team_event": sum(1 for u in unmatched_records if u["Category"] == "non_team_event"),
        "withdrawn_or_unmatched": sum(1 for u in unmatched_records if u["Category"] == "withdrawn_or_unmatched"),
        "anomalies_count": len(anomalies),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Generate verified Kriti 2027 team enrichment SQL and audit CSVs.")
    parser.add_argument("--csv", required=True, type=Path, help="Path to Central Dashboard delegate_registrations.csv")
    parser.add_argument("--xlsx", required=True, type=Path, help="Path to kriti-2027-2026-12-29.xlsx")
    parser.add_argument(
        "--out-dir",
        type=Path,
        default=Path("output/team_enrichment"),
        help="Directory for human-readable matched/unmatched audit CSVs",
    )
    parser.add_argument(
        "--migration",
        type=Path,
        default=Path("supabase/migrations/0028_backfill_kriti_delegate_teams.sql"),
        help="Output path for idempotent SQL migration",
    )
    args = parser.parse_args(argv)
    summary = enrich_teams(args.csv, args.xlsx, args.out_dir, args.migration)
    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
