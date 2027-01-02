/** The declaration AWS's XML documents begin with. */
export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** Text made safe in an XML element or attribute. */
export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** What XML 1.0 can't hold at all, escaped or not: control characters but tab, line feed and carriage return, lone surrogates, U+FFFE and U+FFFF. */
const NOT_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

/** Whether XML can hold the text: what SQS takes in a message, too. */
export const isXmlText = (text: string): boolean => !NOT_XML.test(text);
