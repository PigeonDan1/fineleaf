const tableEnvironments = ['table', 'tabular', 'tabular*', 'tabularx'];
const environments = new Set([...tableEnvironments, 'algorithm', 'algorithmic',
  'equation', 'equation*', 'align', 'align*', 'gather', 'gather*', 'itemize', 'enumerate']);
const headingTags = {
  section: ['h2', 'latex-preview-h2'],
  subsection: ['h3', 'latex-preview-h3'],
  subsubsection: ['h4', 'latex-preview-h3'],
  paragraph: ['div', 'latex-preview-para-lead'],
  subparagraph: ['div', 'latex-preview-para-lead'],
};
const inlineTags = { textit: 'em', emph: 'em', textbf: 'strong', texttt: 'code', underline: 'u' };
const symbols = '%&_$#{}';
export const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);

function group(source, start, open = '{', close = '}') {
  while (/\s/.test(source[start] || '')) start++;
  if (source[start] !== open) return null;
  let depth = 1;
  for (let i = start + 1; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (source[i] === open) depth++;
    else if (source[i] === close && --depth === 0) return { text: source.slice(start + 1, i), end: i + 1 };
  }
  return null;
}

function optional(source, start) {
  return group(source, start, '[', ']');
}

function argumentsAt(source, start, count) {
  const values = [];
  for (let i = 0; i < count; i++) {
    const arg = group(source, start);
    if (!arg) return null;
    values.push(arg.text);
    start = arg.end;
  }
  return { values, end: start };
}

function environment(source, name, start) {
  const tokens = /\\\\|\\(begin|end)\s*\{([\w*]+)\}/g;
  tokens.lastIndex = start;
  let depth = 1;
  for (let token; (token = tokens.exec(source));) {
    if (token[2] !== name) continue;
    depth += token[1] === 'begin' ? 1 : -1;
    if (depth === 0) return { name, text: source.slice(start, token.index), end: tokens.lastIndex };
  }
  return null;
}

function findEnvironment(source, names) {
  for (const match of source.matchAll(/\\\\|\\begin\s*\{([\w*]+)\}/g)) {
    if (names.includes(match[1])) return environment(source, match[1], match.index + match[0].length);
  }
  return null;
}

function dollarMath(source, start) {
  const display = source.startsWith('$$', start);
  const size = display ? 2 : 1;
  for (let i = start + size; i < source.length; i++) {
    if (source[i] === '\\') i++;
    else if (!display && source[i] === '\n') return null;
    else if (source[i] === '$' && (!display || source[i + 1] === '$')) {
      if (i === start + size) return null;
      return { text: source.slice(start + size, i), display, end: i + size };
    }
  }
  return null;
}

function commandArgument(source, command) {
  const tokens = /\\\\|\\([a-zA-Z]+)/g;
  for (const match of source.matchAll(tokens)) {
    if (match[1] === command) {
      const start = match.index + match[0].length;
      return group(source, optional(source, start)?.end ?? start)?.text;
    }
  }
  return undefined;
}

function stripLabels(source) {
  const labels = /\\\\|\\label(?![a-zA-Z])/g;
  let result = '', start = 0;
  for (let token; (token = labels.exec(source));) {
    if (token[0] === '\\\\') continue;
    const arg = group(source, labels.lastIndex);
    if (!arg) continue;
    result += source.slice(start, token.index);
    start = labels.lastIndex = arg.end;
  }
  return result + source.slice(start);
}

function splitTable(source, separator) {
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (depth === 0 && source.startsWith(separator, i)) {
      parts.push(source.slice(start, i));
      i += separator.length - 1;
      if (separator === '\\\\') {
        if (source[i + 1] === '*') i++;
        const spacing = optional(source, i + 1);
        if (spacing) i = spacing.end - 1;
      }
      start = i + 1;
    } else if (char === '\\') i++;
    else if (char === '$') {
      const math = dollarMath(source, i);
      if (math) i = math.end - 1;
    } else if (char === '{') depth++;
    else if (char === '}') depth = Math.max(0, depth - 1);
  }
  parts.push(source.slice(start));
  return parts;
}

const alignment = char => ({ l: 'text', c: 'center', r: 'metric', p: 'text', X: 'text' })[char];
function columnAlignments(spec) {
  const columns = [];
  for (let i = 0; i < spec.length; i++) {
    const arg = spec[i] === '{' && group(spec, i);
    if (arg) i = arg.end - 1;
    else if (alignment(spec[i])) columns.push(alignment(spec[i]));
  }
  return columns;
}

function spanSize(text) {
  const number = Number(text.trim());
  return Number.isInteger(number) && number > 0 && number <= 1000 ? number : 1;
}

function tableCell(source) {
  let text = source.trim(), colspan = 1, rowspan = 1, align;
  for (let i = 0; i < 2; i++) {
    const command = text.match(/^\\(multicolumn|multirow)(?![a-zA-Z])/);
    if (!command) break;
    const start = command[0].length;
    const args = argumentsAt(text, optional(text, start)?.end ?? start, 3);
    if (!args) break;
    const [count, format, content] = args.values;
    if (command[1] === 'multicolumn') {
      colspan = spanSize(count);
      align = columnAlignments(format)[0];
    } else rowspan = spanSize(count);
    text = content.trim();
  }
  return { text, colspan, rowspan, align };
}

function readRows(source) {
  const rows = [];
  let headerRows = 0;
  for (let row of splitTable(source, '\\\\')) {
    row = row.trim();
    for (;;) {
      const rule = row.match(/^\\(toprule|midrule|bottomrule|hline|cmidrule|cline)(?![a-zA-Z])/);
      if (!rule) break;
      const name = rule[1];
      let end = optional(row, rule[0].length)?.end ?? rule[0].length;
      const previous = rows.at(-1);
      if (name === 'cmidrule' || name === 'cline') {
        const trim = group(row, end, '(', ')');
        const columns = group(row, trim?.end ?? end);
        if (!columns) break;
        end = columns.end;
        const limits = columns.text.match(/^(\d+)\s*-\s*(\d+)$/);
        if (previous && limits) previous.rules.push([Number(limits[1]) - 1, Number(limits[2])]);
      } else if (previous && (name === 'midrule' || name === 'hline')) {
        previous.rules.push([0, Infinity]);
        if (name === 'midrule') headerRows ||= rows.length;
      }
      row = row.slice(end).trimStart();
    }
    if (row) rows.push({ cells: splitTable(row, '&').map(tableCell), rules: [] });
  }
  return { rows, headerRows };
}

function renderTable(env, inline) {
  const tabular = env.name === 'table' ? findEnvironment(env.text, tableEnvironments.slice(1)) : env;
  if (!tabular) return null;
  let start = optional(tabular.text, 0)?.end ?? 0;
  if (tabular.name === 'tabular*' || tabular.name === 'tabularx') {
    start = group(tabular.text, start)?.end ?? start;
    start = optional(tabular.text, start)?.end ?? start;
  }
  const spec = group(tabular.text, start);
  if (!spec) return null;
  const columns = columnAlignments(spec.text);
  const { rows, headerRows } = readRows(stripLabels(tabular.text.slice(spec.end)));
  const rowspanEnds = [];
  let split = headerRows;
  const rendered = rows.map(({ cells, rules }, row) => {
    let column = 0;
    return '<tr>' + cells.map(cell => {
      if (rowspanEnds[column] > row && !cell.text) { column++; return ''; }
      while (rowspanEnds[column] > row) column++;
      const first = column;
      column += cell.colspan;
      if (cell.rowspan > 1) {
        for (let i = first; i < column; i++) rowspanEnds[i] = row + cell.rowspan;
        if (row < split && row + cell.rowspan > split) split = 0;
      }
      const align = cell.align || columns[first] || 'text';
      const rule = rules.some(([start, end]) => first >= start && column <= end);
      const attrs = (cell.colspan > 1 ? ' colspan="' + cell.colspan + '"' : '') +
        (cell.rowspan > 1 ? ' rowspan="' + cell.rowspan + '"' : '');
      const tag = row < headerRows ? 'th' : 'td';
      return '<' + tag + attrs + ' class="' + align + (rule ? ' solid-bottom' : '') + '">' +
        inline(cell.text) + '</' + tag + '>';
    }).join('') + '</tr>';
  });
  const caption = commandArgument(env.text, 'caption');
  return '<div class="latex-preview-table-wrap"><div class="paper-table-scroll" tabindex="0">' +
    '<table class="academic-table">' +
    (caption === undefined ? '' : '<caption>' + inline(stripLabels(caption)) + '</caption>') +
    (split ? '<thead>' + rendered.slice(0, split).join('') + '</thead>' : '') +
    '<tbody>' + rendered.slice(split).join('') + '</tbody></table></div></div>';
}

const algorithmKeywords = {
  require: 'Require', ensure: 'Ensure', input: 'Input', output: 'Output',
  state: '', for: 'for', endfor: 'end for', while: 'while', endwhile: 'end while',
  if: 'if', elsif: 'else if', else: 'else', endif: 'end if', return: 'return',
};
const endsAlgorithmScope = new Set(['endfor', 'endwhile', 'endif', 'else', 'elsif']);
const startsAlgorithmScope = new Set(['for', 'while', 'if', 'else', 'elsif']);

function renderAlgorithm(env, inline) {
  const code = env.name === 'algorithm' ? findEnvironment(env.text, ['algorithmic']) : env;
  const source = stripLabels(code ? code.text.slice(optional(code.text, 0)?.end ?? 0) : env.text);
  const lines = [];
  let level = 0, line = null;
  function flush() {
    if (line && (line.keyword || line.text.trim() || line.comment)) {
      const keyword = line.keyword ? '<strong>' + line.keyword + '</strong> ' : '';
      const comment = line.comment ? '<span class="latex-preview-algo-comment">' + inline(line.comment) + '</span>' : '';
      lines.push('<div class="latex-preview-algo-line" style="--indent:' + Math.min(line.level, 12) + '">' +
        '<span>' + keyword + inline(line.text.trim()) + '</span>' + comment + '</div>');
    }
    line = null;
  }
  function addText(text) {
    for (const [index, part] of text.split(/\r?\n/).entries()) {
      if (index > 0 && line?.text.trim()) flush();
      if (part.trim() || line) {
        line ??= { level, text: '' };
        line.text += part;
      }
    }
  }
  const tokens = /\$|\\\\|\\([a-zA-Z]+)/g;
  let start = 0;
  for (let match; (match = tokens.exec(source));) {
    const command = match[1]?.toLowerCase();
    if (match[0] === '$') {
      const math = dollarMath(source, match.index);
      if (math) tokens.lastIndex = math.end;
      continue;
    }
    const arg = group(source, tokens.lastIndex);
    if (command === 'comment' && arg) {
      addText(source.slice(start, match.index));
      line ??= { level, text: '' };
      line.comment = arg.text;
      start = tokens.lastIndex = arg.end;
    } else if (command === 'caption' && arg) {
      addText(source.slice(start, match.index));
      start = tokens.lastIndex = arg.end;
    } else if (Object.hasOwn(algorithmKeywords, command)) {
      addText(source.slice(start, match.index));
      if (command === 'return' && line && !line.text.trim()) {
        line.keyword = algorithmKeywords.return;
        line.text = arg?.text ?? '';
        start = tokens.lastIndex = arg?.end ?? tokens.lastIndex;
        continue;
      }
      flush();
      if (endsAlgorithmScope.has(command)) level = Math.max(0, level - 1);
      line = { level, keyword: algorithmKeywords[command], text: arg?.text ?? '' };
      if (startsAlgorithmScope.has(command)) level++;
      start = tokens.lastIndex = arg?.end ?? tokens.lastIndex;
    } else if (arg) tokens.lastIndex = arg.end;
  }
  addText(source.slice(start));
  flush();
  const caption = commandArgument(env.text, 'caption');
  return '<div class="latex-preview-algo">' +
    (caption === undefined ? '' : '<div class="latex-preview-algo-caption">' + inline(stripLabels(caption)) + '</div>') +
    '<div class="latex-preview-algo-body">' + lines.join('') + '</div></div>';
}

function listItems(source) {
  const items = [];
  const tokens = /\$|\\\\|\\(item|begin)(?![a-zA-Z])/g;
  let start;
  for (let match; (match = tokens.exec(source));) {
    if (match[0] === '$') {
      const math = dollarMath(source, match.index);
      if (math) tokens.lastIndex = math.end;
    } else if (match[1] === 'begin') {
      const name = group(source, tokens.lastIndex);
      const nested = name && environment(source, name.text, name.end);
      if (nested) tokens.lastIndex = nested.end;
    } else if (match[1] === 'item') {
      if (start !== undefined) items.push(source.slice(start, match.index).trim());
      start = optional(source, tokens.lastIndex)?.end ?? tokens.lastIndex;
      tokens.lastIndex = start;
    }
  }
  if (start !== undefined) items.push(source.slice(start).trim());
  return items;
}

export function hasBlockLatex(text) {
  for (const [, command] of String(text ?? '').matchAll(/\\\\|\\(begin\s*\{[\w*]+\}|[a-zA-Z]+|\[)/g)) {
    if (command === '[' || Object.hasOwn(headingTags, command)) return true;
    if (command?.startsWith('begin') && environments.has(command.slice(command.indexOf('{') + 1, -1))) return true;
  }
  return false;
}

// The math renderer returns trusted markup. Citation values are always treated as text.
export function renderLatexPreview(text, { renderMath, resolveCitation, block = true } = {}) {
  const math = (latex, display, fallback) => {
    const html = renderMath?.(latex, display, fallback) ?? escapeHtml(fallback);
    return display ? '<span class="math-display-block">' + html + '</span>' : html;
  };

  function render(source, allowBlocks, depth = 0) {
    if (depth >= 32) return escapeHtml(source);
    const inline = text => render(text, false, depth + 1);
    const nested = text => render(text, true, depth + 1);
    const tokens = /~?\\cite(?![a-zA-Z])|\\([a-zA-Z]+|.)|\$/gs;
    const parts = [];
    let start = 0;
    for (let match; (match = tokens.exec(source));) {
      const command = match[1];
      const at = match.index;
      let end = tokens.lastIndex, html;
      if (match[0] === '$') {
        const formula = dollarMath(source, at);
        if (formula) {
          end = formula.end;
          html = math(formula.text, formula.display, source.slice(at, end));
        }
      } else if (match[0] === '\\cite' || match[0] === '~\\cite') {
        const keys = group(source, end);
        if (keys) {
          end = keys.end;
          html = '[' + keys.text.split(',').map(key => {
            const value = key.trim();
            return escapeHtml(String(resolveCitation?.(value) ?? value));
          }).join(', ') + ']';
        }
      } else if (command && symbols.includes(command)) html = escapeHtml(command);
      else if (Object.hasOwn(inlineTags, command)) {
        const arg = group(source, end);
        if (arg) {
          end = arg.end;
          const tag = inlineTags[command];
          html = '<' + tag + '>' + inline(arg.text) + '</' + tag + '>';
        }
      } else if (allowBlocks && Object.hasOwn(headingTags, command)) {
        if (source[end] === '*') end++;
        const title = group(source, optional(source, end)?.end ?? end);
        if (title) {
          end = title.end;
          const [tag, style] = headingTags[command];
          html = '<' + tag + ' class="' + style + '">' + inline(title.text) + '</' + tag + '>';
        }
      } else if (allowBlocks && command === '[') {
        const closing = /\\\\|\\\]/g;
        closing.lastIndex = end;
        for (let token; (token = closing.exec(source));) {
          if (token[0] === '\\\\') continue;
          const formula = stripLabels(source.slice(end, token.index)).trim();
          end = closing.lastIndex;
          html = math(formula, true, formula);
          break;
        }
      } else if (allowBlocks && command === 'resizebox') {
        const args = argumentsAt(source, source[end] === '*' ? end + 1 : end, 3);
        const env = args && findEnvironment(args.values[2], tableEnvironments);
        if (env) {
          html = renderTable(env, inline);
          end = args.end;
        }
      } else if (allowBlocks && command === 'centering') {
        html = '';
      } else if (allowBlocks && command === 'begin') {
        const name = group(source, end);
        const env = name && environments.has(name.text) && environment(source, name.text, name.end);
        if (env) {
          end = env.end;
          if (tableEnvironments.includes(env.name)) html = renderTable(env, inline);
          else if (env.name === 'algorithm' || env.name === 'algorithmic') html = renderAlgorithm(env, inline);
          else if (env.name === 'itemize' || env.name === 'enumerate') {
            const tag = env.name === 'itemize' ? 'ul' : 'ol';
            html = '<' + tag + ' class="latex-preview-list">' +
              listItems(env.text).map(item => '<li>' + nested(item) + '</li>').join('') + '</' + tag + '>';
          } else {
            const inner = stripLabels(env.text).trim();
            const wrapper = env.name.startsWith('align') ? 'aligned' : env.name.startsWith('gather') ? 'gathered' : null;
            const latex = wrapper ? '\\begin{' + wrapper + '}' + inner + '\\end{' + wrapper + '}' : inner;
            html = math(latex, true, inner);
          }
        }
      }
      if (html == null) continue;
      parts.push(escapeHtml(source.slice(start, at)).replace(/--/g, '–'), html);
      start = tokens.lastIndex = end;
    }
    return parts.join('') + escapeHtml(source.slice(start)).replace(/--/g, '–');
  }

  return render(String(text ?? ''), block);
}
