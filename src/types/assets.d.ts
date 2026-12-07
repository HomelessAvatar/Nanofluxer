// SPDX-License-Identifier: AGPL-3.0-or-later

declare module '*.sql' {
  const sql: string;
  export default sql;
}

declare module '*.png' {
  const path: string;
  export default path;
}

declare module '*.ico' {
  const path: string;
  export default path;
}

declare module '*.svg' {
  const svg: string;
  export default svg;
}
