declare module 'npm:jszip@3.10.1' {
  const JSZip: {
    loadAsync(data: Uint8Array): Promise<{
      files: Record<string, unknown>;
      file(name: string): unknown;
    }>;
  };
  export default JSZip;
}


// The Edge Function modules read secrets through Deno.env; tests that import them stub it with vi.stubGlobal('Deno', …).
declare const Deno: { env: { get(key: string): string | undefined } };
