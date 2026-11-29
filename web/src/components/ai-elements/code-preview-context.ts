import { createContext } from "react";
import type { BundledLanguage } from "shiki";

/** A code block to show on its own, large, in the preview dialog. */
export interface CodePreview {
  /**
   * Names the block across renders (a tool card's id and which of its
   * blocks), so focus can go back to its enlarge button when the preview
   * closes, even after the card was rendered anew.
   */
  id: string;
  /** The dialog's title: what the block is (an output, a file's path). */
  title: string;
  code: string;
  language: BundledLanguage;
  showLineNumbers: boolean;
  /**
   * What takes focus when the preview closes and the block's enlarge
   * button is gone (its card closed, say); none by default.
   */
  focusFallback?: () => HTMLElement | null;
}

/** Opens the preview dialog; null where no dialog is provided. */
export const CodePreviewContext = createContext<
  ((preview: CodePreview) => void) | null
>(null);

/** The attribute that marks a block's enlarge button with the block's preview id. */
export const PREVIEW_ID_ATTRIBUTE = "data-code-preview";

/** The attribute that marks a code block that can be previewed with its preview id. */
export const CODE_BLOCK_ATTRIBUTE = "data-code-block";

/** How far a block is scrolled, both ways. */
export interface CodeScroll {
  top: number;
  left: number;
}

/**
 * Where blocks remember how far they are scrolled, by preview id, so a
 * block rendered anew shows the same part; none by default.
 */
export interface CodeScrollMemory {
  get: (id: string) => CodeScroll | undefined;
  set: (id: string, scroll: CodeScroll) => void;
}

export const CodeScrollContext = createContext<CodeScrollMemory | null>(null);
