/** Runs one action: marks it busy, reports its error, then reloads the page data. */
export type Run = (label: string, action: () => Promise<void>) => Promise<void>;
