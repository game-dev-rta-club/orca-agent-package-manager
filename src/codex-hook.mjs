// Only this package has a known registration step. Other packages (including
// forks with similarly named scripts) and unselected folders stay copy-only.
export function hasCodexHook(pkg) {
  return (
    pkg.name === 'game-dev-rta-club/agentic-stack' &&
    pkg.folders?.includes('hooks') &&
    ['hooks/agentic-stack/setup.rb', 'hooks/agentic-stack/codex-session-start.rb'].every((path) =>
      pkg.copies?.some((file) => file.path === path),
    )
  )
}
