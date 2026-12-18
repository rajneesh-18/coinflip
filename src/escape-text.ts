const MARKDOWN_SPECIAL = new Set('\\`*_{}[]()#+.!|>~-');

export function escapeText(value: string, markdown = true): string {
  let escaped = '';
  for (const character of value) {
    if (/[\u0000-\u001f\u007f-\u009f]/.test(character)) escaped += ' ';
    else if (character === '@') escaped += '@​';
    else if (character === '<') escaped += '&lt;';
    else if (character === '>') escaped += '&gt;';
    else {
      if (markdown && MARKDOWN_SPECIAL.has(character)) escaped += '\\';
      escaped += character;
    }
  }
  return escaped;
}

export function plainText(value: string, limit: number): string {
  return [...value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '')]
    .slice(0, limit).join('');
}
