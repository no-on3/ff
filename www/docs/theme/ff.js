// The bar's way back to FF: the website and the console, before mdBook's own buttons. A page read without scripts
// finds both on the first page.
(() => {
  const buttons = document.querySelector(".right-buttons");
  if (!buttons) return;
  const links = [
    ["ffunc.cloud", "https://www.ffunc.cloud/"],
    ["Console", "https://console.dev.ffunc.cloud/"],
  ];
  for (const [text, href] of links.reverse()) {
    const link = document.createElement("a");
    link.className = "ff-link";
    link.href = href;
    link.textContent = text;
    buttons.prepend(link);
  }
})();
