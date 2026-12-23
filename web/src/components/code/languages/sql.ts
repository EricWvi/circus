import { MySQL, PostgreSQL, SQLite, StandardSQL } from "@codemirror/lang-sql"

export const sqlLanguage = StandardSQL.language
export const postgresqlLanguage = PostgreSQL.language
export const mysqlLanguage = MySQL.language
export const sqliteLanguage = SQLite.language
