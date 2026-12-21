// Internal (not on the compiler barrel). The public option types spell this out inline
// (`(text: string) => number`) so their declarations name nothing consumers cannot import.

/** Synchronous token counter (a primed TokenCache lookup or a test estimate). */
export type SyncTokenCounter = (text: string) => number;
