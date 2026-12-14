// "This site's own page is asking", for the edge routes that carry a member's decision: the
// answer to a confirm card (`POST /api/chat/:id/confirm`, server/confirm-broker.ts). The session
// cookie is SameSite=Lax, which already keeps it off another site's POST; these routes do not rest
// on that alone, and ask the request to say it is same-origin and to carry a JSON body, the two
// things a form or a script on another site cannot both do with a member's cookie.
//
// `worker/held-components.ts` holds its own copy of the same two checks for the approve route;
// when its change lands, that file imports these and the copy goes (one meaning, one place).

/** The request says it is same-origin: an `Origin` that is this site, a `Sec-Fetch-Site` of
 *  `same-origin`, and at least one of the two present. */
export function fromThisSite(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin === null && site === null) return false;
  if (origin !== null && origin !== new URL(request.url).origin) return false;
  return site === null || site === 'same-origin';
}

/** This site's own page asking, with a JSON body. */
export const fromThisSiteAsJson = (request: Request): boolean =>
  fromThisSite(request) && (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json';

/** `POST /api/chat/:id/confirm`: a member answering a confirm card. */
export const IS_CHAT_CONFIRM = /^\/api\/chat\/[^/]+\/confirm$/;
