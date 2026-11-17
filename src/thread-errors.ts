// Error helpers shared by the thread writer modules.

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const errCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;
