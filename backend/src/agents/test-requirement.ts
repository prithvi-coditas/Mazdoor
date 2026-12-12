/** Deterministic "does this diff need tests?" rules (no model involved). */
export const isTestFile = (p: string) => /(^|\/)(__tests__|tests?|spec|e2e)\//i.test(p) || /\.(test|spec)\.[a-z0-9]+$/i.test(p);
const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|py|go|java|kt|rb|rs|cs|php|swift|scala)$/i;
const NOT_PRODUCTION = /(^|\/)(docs?|\.github|\.husky|\.storybook|storybook|scripts?|migrations?|__mocks__|fixtures?|mocks?|e2e)\//i;
const TOOL_CONFIG = /(^|\/)(vite|vitest|jest|webpack|rollup|babel|eslint|prettier|tsconfig|tailwind|postcss|next|nuxt|svelte|playwright|cypress|karma|metro|gulpfile|gruntfile)[^/]*\.(c|m)?[jt]sx?$|\.d\.ts$|\.config\.[cm]?[jt]s$|\.setup\.[cm]?[jt]s$/i;

/** Changed source files that carry behaviour (not tests, docs, tool configuration, mocks, scripts or styles). */
export function productionFiles(changed: string[]): string[] {
  return changed.filter((p) => CODE.test(p) && !isTestFile(p) && !NOT_PRODUCTION.test(p) && !TOOL_CONFIG.test(p));
}

export function testsRequired(changed: string[]): { required: boolean; prod: string[]; tests: string[] } {
  const prod = productionFiles(changed); const tests = changed.filter(isTestFile);
  return { required: prod.length > 0, prod, tests };
}
