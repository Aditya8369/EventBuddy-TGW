export const WAITLIST_PAGE_SIZE = 20;
export const EMPTY_WAITLIST = { pages: [], entries: [], totalCount: 0, hasMore: false };

async function fetchWaitlistPage(api, eventId, page, signal) {
  const { data } = await api.get(`/registrations/event/${eventId}/waitlist`, {
    params: { page, limit: WAITLIST_PAGE_SIZE },
    signal,
  });
  signal?.throwIfAborted();
  if (!data?.success || !Array.isArray(data.waitlist) || !Number.isInteger(data.totalCount)) {
    throw new Error("Invalid waitlist response");
  }
  return data;
}

function hasSameEntries(page, other) {
  return page.length === other.length && page.every((entry, index) => entry._id === other[index]._id);
}

/**
 * Loads the page after the ones in `loaded` and returns the waitlist with it.
 *
 * Pages are offsets into a queue that keeps moving: when someone is promoted or leaves, everyone
 * behind moves up and the next page starts too late. So the loaded pages are read again, last one
 * first, until one has not changed. People only join at the end, so an unchanged page means that
 * nobody ahead of it has left.
 */
export async function loadNextWaitlistPage(api, eventId, loaded, signal) {
  const next = await fetchWaitlistPage(api, eventId, loaded.pages.length + 1, signal);
  const pages = [...loaded.pages, next.waitlist];

  let latest = next;
  for (let page = loaded.pages.length; page > 0; page -= 1) {
    latest = await fetchWaitlistPage(api, eventId, page, signal);
    if (hasSameEntries(latest.waitlist, pages[page - 1])) break;
    pages[page - 1] = latest.waitlist;
  }

  // An empty page at the end says nothing about the ones before it, so it is asked for again.
  while (pages.at(-1)?.length === 0) pages.pop();

  // Someone who moves up between these requests is on two pages. The page further up was read
  // last, so its copy is kept.
  const entries = new Map();
  for (const entry of pages.flat()) {
    if (!entries.has(entry._id)) entries.set(entry._id, entry);
  }

  return {
    pages,
    entries: [...entries.values()],
    totalCount: latest.totalCount,
    // Not next.hasMore: someone may have left or joined between the requests above.
    hasMore: entries.size < latest.totalCount,
  };
}
