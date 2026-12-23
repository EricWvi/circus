import { sass, sassLanguage } from "@codemirror/lang-sass"

/** SCSS: Sass with braces and semicolons. */
export const scssLanguage = sassLanguage
/** Sass in its indented syntax. */
export const indentedSassLanguage = sass({ indented: true }).language
