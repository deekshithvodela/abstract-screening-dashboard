-- External submission refs (kriti. 2027 integration, 4 Dec 2026).
--
-- The KRITI registration site collects abstracts and sends them here for judging; this lets a submission carry the
-- sender's own reference, so a resend updates the same row and an export can echo the reference back. Nothing else
-- about submissions changes, and a row without a reference behaves exactly as before.

alter table public.submissions
  add column if not exists external_ref text,
  add column if not exists external_source text;

create unique index if not exists uq_submissions_external_ref
  on public.submissions (external_source, external_ref)
  where external_ref is not null;

comment on column public.submissions.external_ref is 'The sending system''s own reference (KRITI: SUB-XXXXXX). Null for submissions made here.';
comment on column public.submissions.external_source is 'Which system sent it (KRITI: ''kriti''). Null for submissions made here.';
