## Backend changes

- A change to an API's response is checked against every caller of it, tests included.
- A database migration that has run anywhere is never edited: a fix is a new migration.
