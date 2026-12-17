export type PaletteCommand = { label: string; keys?: string; run: () => void };

/** Fired on `window` by any button that wants to open the command palette. */
export const OPEN_PALETTE_EVENT = "quackify:open-palette";
