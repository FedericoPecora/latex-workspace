// Turns a TeX log into a list of problems with a file and a line, by following
// the "(file" ... ")" nesting TeX prints as it opens and closes input files.

export interface Problem { level: 'error' | 'warning' | 'badbox'; file: string; line: number | null; message: string }

export function parseLog(log: string, main: string): Problem[] {
  const out: Problem[] = [];
  const stack: string[] = [];
  const lines = log.replace(/\r/g, '').split('\n');
  // TeX wraps log lines at 79 characters; rejoin them so file names stay whole.
  const joined: string[] = [];
  for (const l of lines) {
    if (joined.length && joined[joined.length - 1].length === 79 && !/^[!(]|^l\.\d/.test(l)) joined[joined.length - 1] += l;
    else joined.push(l);
  }
  const current = () => normalise(stack[stack.length - 1] || main);

  for (let i = 0; i < joined.length; i++) {
    const l = joined[i];
    if (l.startsWith('!')) {
      let message = l.slice(1).trim();
      let line: number | null = null;
      for (let j = i + 1; j < Math.min(joined.length, i + 30); j++) {
        const m = joined[j].match(/^l\.(\d+)/);
        if (m) { line = +m[1]; break; }
        if (j === i + 1 && joined[j] && !joined[j].startsWith(' ') && !joined[j].startsWith('See ')) message += ' ' + joined[j].trim();
      }
      out.push({ level: 'error', file: current(), line, message });
      continue;
    }
    let m = l.match(/^(?:LaTeX|Package|Class|pdfTeX)\s*(\S*)\s*Warning: (.*)$/);
    if (m) {
      let message = (m[1] ? m[1] + ': ' : '') + m[2];
      let j = i + 1;
      while (j < joined.length && /^\(\S+\)\s/.test(joined[j])) { message += ' ' + joined[j].replace(/^\(\S+\)\s+/, ''); j++; }
      const at = message.match(/on input line (\d+)/);
      out.push({ level: 'warning', file: current(), line: at ? +at[1] : null, message: message.replace(/\s+/g, ' ').trim() });
    }
    m = l.match(/^(Overfull|Underfull) \\[hv]box .*?(?:at lines? (\d+))?/);
    if (m) out.push({ level: 'badbox', file: current(), line: m[2] ? +m[2] : null, message: l.trim() });

    // Track input files: "(./chapter.tex" opens, ")" closes.
    const re = /\(([^()\s]*\.[A-Za-z0-9]+)|\)/g;
    let t: RegExpExecArray | null;
    while ((t = re.exec(l))) {
      if (t[0] === ')') stack.pop();
      else stack.push(t[1]);
    }
  }
  return out;
}

function normalise(p: string): string {
  return p.replace(/^\.\//, '').replace(/^"|"$/g, '');
}
