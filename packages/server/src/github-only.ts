// The pull request routes' 404 for a run on another git host; a deleted run's 404 reads otherwise.
// On its own, since the server and the page both import it: the compiled binary cannot load a module
// that is also embedded as text, as page-shared.ts is.
export const GITHUB_ONLY = "pull requests are shown for GitHub only";
