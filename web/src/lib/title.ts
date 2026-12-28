/**
 * The browser tab's title: the page first, then whose portal it is.
 *
 * The page says its name (PageHeader) and the brand says its own
 * (useDocumentBrand), in either order, so both come through here. Somebody
 * with a screen reader hears the title when a page opens, and somebody with
 * six tabs open reads it: the same words on every page tell neither anything.
 */
let site = document.title;
let page = '';
const show = () => {
  document.title = page ? `${page} — ${site}` : site;
};

export function setSiteTitle(name: string) {
  site = name;
  show();
}

/** Returns what takes it away again. */
export function setPageTitle(name: string) {
  page = name;
  show();
  return () => {
    if (page !== name) return;
    page = '';
    show();
  };
}
