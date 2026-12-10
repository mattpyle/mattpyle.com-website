# Sourced by pre-push. `lints_path <path>` succeeds when `npm run lint` covers the
# path: a file ESLint or Stylelint lints, or a file that changes their verdict.
# tests/tooling/pre-push.test.mjs holds it equal to what the two linters lint.
lints_path() {
  case $1 in
    src/styles/tokens.css|src/styles/workbench-swatches.css) return 1 ;;
    package.json|package-lock.json|eslint-suppressions.json|stylelint-suppressions.json) return 0 ;;
    src/*.css) return 0 ;;
    src/*|scripts/*|lint/*|tests/*) ;;
    */*) return 1 ;;
  esac
  case $1 in
    *.astro|*.ts|*.mts|*.cts|*.tsx|*.mjs|*.js|*.cjs|*.jsx) return 0 ;;
  esac
  return 1
}
