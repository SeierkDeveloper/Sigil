// Shared privacy scores on the site: where an app's section is on the public page.

/** The id of an app's section on /scores, from its public id. */
export function scoreAnchor(appId: string): string {
  return `app-${appId.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
}
