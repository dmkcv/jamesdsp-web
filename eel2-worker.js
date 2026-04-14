// EEL2 AudioWorklet Processor — JS interpreter for JamesDSP Liveprog scripts
// Supports: @init/@sample, spl0/spl1/srate, sliders, variables, functions,
//           if/else, while, loop, ternary, memory[], instance(), local()

// ============================================================
// Tokenizer
// ============================================================
const TT = {
  NUM: 'NUM', ID: 'ID', STR: 'STR', OP: 'OP',
  LPAREN: '(', RPAREN: ')', LBRACKET: '[', RBRACKET: ']',
  SEMI: ';', COMMA: ',', QUEST: '?', COLON: ':', DOT: '.',
  EOF: 'EOF'
};

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    // Whitespace
    if (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n') { i++; continue; }
    // Line comment
    if (src[i] === '/' && src[i+1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (src[i] === '/' && src[i+1] === '*') {
      i += 2;
      while (i < src.length - 1 && !(src[i] === '*' && src[i+1] === '/')) i++;
      i += 2;
      continue;
    }
    // Number: decimal, hex, scientific
    if (src[i] >= '0' && src[i] <= '9' || (src[i] === '.' && i+1 < src.length && src[i+1] >= '0' && src[i+1] <= '9')) {
      let start = i;
      if (src[i] === '0' && (src[i+1] === 'x' || src[i+1] === 'X')) {
        i += 2;
        while (i < src.length && /[0-9a-fA-F]/.test(src[i])) i++;
      } else {
        while (i < src.length && src[i] >= '0' && src[i] <= '9') i++;
        if (i < src.length && src[i] === '.') { i++; while (i < src.length && src[i] >= '0' && src[i] <= '9') i++; }
        if (i < src.length && (src[i] === 'e' || src[i] === 'E')) {
          i++;
          if (i < src.length && (src[i] === '+' || src[i] === '-')) i++;
          while (i < src.length && src[i] >= '0' && src[i] <= '9') i++;
        }
      }
      tokens.push({ t: TT.NUM, v: Number(src.slice(start, i)) });
      continue;
    }
    // $constant or $'char'
    if (src[i] === '$') {
      i++;
      if (src[i] === '\'') {
        i++;
        const ch = src[i]; i++;
        if (src[i] === '\'') i++;
        tokens.push({ t: TT.NUM, v: ch.charCodeAt(0) });
      } else if (src[i] === 'x' || src[i] === 'X') {
        i++;
        let start = i;
        while (i < src.length && /[0-9a-fA-F]/.test(src[i])) i++;
        tokens.push({ t: TT.NUM, v: parseInt(src.slice(start, i), 16) });
      } else {
        let start = i;
        while (i < src.length && /[a-zA-Z0-9_]/.test(src[i])) i++;
        const name = src.slice(start, i);
        const constants = { pi: Math.PI, e: Math.E, phi: 1.618033988749895 };
        tokens.push({ t: TT.NUM, v: constants[name.toLowerCase()] ?? 0 });
      }
      continue;
    }
    // String
    if (src[i] === '"') {
      i++;
      let s = '';
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && i+1 < src.length) { i++; s += src[i]; }
        else s += src[i];
        i++;
      }
      i++; // closing "
      tokens.push({ t: TT.STR, v: s });
      continue;
    }
    // Identifier
    if (/[a-zA-Z_]/.test(src[i])) {
      let start = i;
      while (i < src.length && /[a-zA-Z0-9_.]/.test(src[i])) i++;
      tokens.push({ t: TT.ID, v: src.slice(start, i) });
      continue;
    }
    // Multi-char operators
    const c2 = src.slice(i, i+2);
    const c3 = src.slice(i, i+3);
    if (['<<=','>>='].includes(c3)) { tokens.push({ t: TT.OP, v: c3 }); i += 3; continue; }
    if (['==','!=','<=','>=','&&','||','+=','-=','*=','/=','%=','&=','|=','^=','<<','>>'].includes(c2)) {
      tokens.push({ t: TT.OP, v: c2 }); i += 2; continue;
    }
    // Single char tokens
    const ch = src[i];
    if (ch === '(') { tokens.push({ t: TT.LPAREN }); i++; continue; }
    if (ch === ')') { tokens.push({ t: TT.RPAREN }); i++; continue; }
    if (ch === '[') { tokens.push({ t: TT.LBRACKET }); i++; continue; }
    if (ch === ']') { tokens.push({ t: TT.RBRACKET }); i++; continue; }
    if (ch === ';') { tokens.push({ t: TT.SEMI }); i++; continue; }
    if (ch === ',') { tokens.push({ t: TT.COMMA }); i++; continue; }
    if (ch === '?') { tokens.push({ t: TT.QUEST }); i++; continue; }
    if (ch === ':') { tokens.push({ t: TT.COLON }); i++; continue; }
    if ('+-*/%&|^~!<>='.includes(ch)) { tokens.push({ t: TT.OP, v: ch }); i++; continue; }
    i++; // skip unknown
  }
  tokens.push({ t: TT.EOF });
  return tokens;
}

// ============================================================
// Parser — recursive descent → AST
// ============================================================
function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const expect = (t, v) => {
    const tok = next();
    if (tok.t !== t || (v !== undefined && tok.v !== v))
      throw new Error(`EEL2 parse error: expected ${t}${v ? '=' + v : ''}, got ${tok.t}=${tok.v}`);
    return tok;
  };
  const is = (t, v) => peek().t === t && (v === undefined || peek().v === v);

  function stmtList(terminator) {
    const stmts = [];
    while (!is(TT.EOF) && !(terminator && is(terminator.t, terminator.v))) {
      stmts.push(stmt());
      while (is(TT.SEMI)) next(); // consume optional semicolons
    }
    return { type: 'block', body: stmts };
  }

  function stmt() {
    // function definition: function name(params) instance(...) local(...) (body);
    if (is(TT.ID, 'function')) {
      next();
      const name = next().v;
      expect(TT.LPAREN);
      const params = [];
      while (!is(TT.RPAREN)) {
        if (is(TT.COMMA)) next();
        else params.push(next().v);
      }
      expect(TT.RPAREN);
      let instanceVars = [], localVars = [];
      while (is(TT.ID, 'instance') || is(TT.ID, 'local')) {
        const kind = next().v;
        expect(TT.LPAREN);
        const vars = [];
        while (!is(TT.RPAREN)) {
          if (is(TT.COMMA)) next();
          else vars.push(next().v);
        }
        expect(TT.RPAREN);
        if (kind === 'instance') instanceVars = vars;
        else localVars = vars;
      }
      const body = parenBlock();
      if (is(TT.SEMI)) next();
      return { type: 'funcdef', name, params, instanceVars, localVars, body };
    }
    return expr();
  }

  function parenBlock() {
    if (is(TT.LPAREN)) {
      next();
      const block = stmtList({ t: TT.RPAREN });
      expect(TT.RPAREN);
      return block;
    }
    return expr();
  }

  function expr() { return assign(); }

  function assign() {
    let left = ternary();
    if (is(TT.OP) && ['=','+=','-=','*=','/=','%=','&=','|=','^=','<<=','>>='].includes(peek().v)) {
      const op = next().v;
      const right = assign();
      if (op === '=') return { type: 'assign', target: left, value: right };
      const binOp = op.slice(0, -1);
      return { type: 'assign', target: left, value: { type: 'binop', op: binOp, left, right } };
    }
    return left;
  }

  function ternary() {
    let cond = logOr();
    if (is(TT.QUEST)) {
      next();
      const then = ternary();
      expect(TT.COLON);
      const els = ternary();
      return { type: 'ternary', cond, then, els };
    }
    return cond;
  }

  function logOr() {
    let left = logAnd();
    while (is(TT.OP, '||')) { next(); left = { type: 'binop', op: '||', left, right: logAnd() }; }
    return left;
  }

  function logAnd() {
    let left = bitOr();
    while (is(TT.OP, '&&')) { next(); left = { type: 'binop', op: '&&', left, right: bitOr() }; }
    return left;
  }

  function bitOr() {
    let left = bitXor();
    while (is(TT.OP, '|')) { next(); left = { type: 'binop', op: '|', left, right: bitXor() }; }
    return left;
  }

  function bitXor() {
    let left = bitAnd();
    while (is(TT.OP, '^')) { next(); left = { type: 'binop', op: '^', left, right: bitAnd() }; }
    return left;
  }

  function bitAnd() {
    let left = equality();
    while (is(TT.OP, '&')) { next(); left = { type: 'binop', op: '&', left, right: equality() }; }
    return left;
  }

  function equality() {
    let left = comparison();
    while (is(TT.OP) && (peek().v === '==' || peek().v === '!=')) {
      const op = next().v;
      left = { type: 'binop', op, left, right: comparison() };
    }
    return left;
  }

  function comparison() {
    let left = shift();
    while (is(TT.OP) && ['<','>','<=','>='].includes(peek().v)) {
      const op = next().v;
      left = { type: 'binop', op, left, right: shift() };
    }
    return left;
  }

  function shift() {
    let left = addSub();
    while (is(TT.OP) && (peek().v === '<<' || peek().v === '>>')) {
      const op = next().v;
      left = { type: 'binop', op, left, right: addSub() };
    }
    return left;
  }

  function addSub() {
    let left = mulDiv();
    while (is(TT.OP) && (peek().v === '+' || peek().v === '-')) {
      const op = next().v;
      left = { type: 'binop', op, left, right: mulDiv() };
    }
    return left;
  }

  function mulDiv() {
    let left = unary();
    while (is(TT.OP) && (peek().v === '*' || peek().v === '/' || peek().v === '%')) {
      const op = next().v;
      left = { type: 'binop', op, left, right: unary() };
    }
    return left;
  }

  function unary() {
    if (is(TT.OP, '-')) { next(); return { type: 'unary', op: '-', expr: unary() }; }
    if (is(TT.OP, '+')) { next(); return unary(); }
    if (is(TT.OP, '!')) { next(); return { type: 'unary', op: '!', expr: unary() }; }
    if (is(TT.OP, '~')) { next(); return { type: 'unary', op: '~', expr: unary() }; }
    return postfix();
  }

  function postfix() {
    let node = primary();
    while (true) {
      if (is(TT.LBRACKET)) {
        next();
        const index = expr();
        expect(TT.RBRACKET);
        node = { type: 'index', obj: node, index };
      } else break;
    }
    return node;
  }

  function primary() {
    // Number literal
    if (is(TT.NUM)) return { type: 'num', value: next().v };
    // String literal
    if (is(TT.STR)) return { type: 'str', value: next().v };
    // Paren block or grouping
    if (is(TT.LPAREN)) {
      next();
      const inner = stmtList({ t: TT.RPAREN });
      expect(TT.RPAREN);
      return inner.body.length === 1 ? inner.body[0] : inner;
    }
    // Keywords
    if (is(TT.ID)) {
      const name = peek().v;
      // if
      if (name === 'if') {
        next();
        expect(TT.LPAREN);
        const cond = expr();
        expect(TT.RPAREN);
        const then = parenBlockOrExpr();
        let els = null;
        while (is(TT.SEMI)) next();
        if (is(TT.ID, 'else')) {
          next();
          els = parenBlockOrExpr();
        }
        return { type: 'if', cond, then, els };
      }
      // while
      if (name === 'while') {
        next();
        expect(TT.LPAREN);
        const cond = expr();
        expect(TT.RPAREN);
        const body = parenBlockOrExpr();
        return { type: 'while', cond, body };
      }
      // loop
      if (name === 'loop') {
        next();
        expect(TT.LPAREN);
        const count = expr();
        expect(TT.COMMA);
        const body = expr();
        expect(TT.RPAREN);
        return { type: 'loop', count, body };
      }
      // identifier or function call
      next();
      // Function call: name(args)
      if (is(TT.LPAREN) && !['instance','local'].includes(name)) {
        // Check if it's actually a function call (not a paren-block after assignment)
        next(); // consume (
        const args = [];
        if (!is(TT.RPAREN)) {
          args.push(expr());
          while (is(TT.COMMA)) { next(); args.push(expr()); }
        }
        expect(TT.RPAREN);
        let node = { type: 'call', name, args };
        // Allow chained indexing after call
        while (is(TT.LBRACKET)) {
          next();
          const index = expr();
          expect(TT.RBRACKET);
          node = { type: 'index', obj: node, index };
        }
        return node;
      }
      // Plain variable with possible index
      let node = { type: 'var', name };
      while (is(TT.LBRACKET)) {
        next();
        const index = expr();
        expect(TT.RBRACKET);
        node = { type: 'index', obj: node, index };
      }
      return node;
    }
    // Fallback: skip and return 0
    if (!is(TT.EOF)) next();
    return { type: 'num', value: 0 };
  }

  function parenBlockOrExpr() {
    if (is(TT.LPAREN)) return parenBlock();
    return expr();
  }

  return stmtList();
}

// ============================================================
// EEL2 Script Parser (header + sections)
// ============================================================
function parseEEL2Script(code) {
  const lines = code.split('\n');
  const sliders = {};
  let desc = '';
  let initCode = '', sampleCode = '';
  let section = 'header';

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('desc:')) { desc = trimmed.slice(5).trim(); continue; }
    const sliderMatch = trimmed.match(/^slider(\d+)\s*:\s*([-\d.]+)\s*<\s*([-\d.]+)\s*,\s*([-\d.]+)\s*>\s*(.*)$/);
    if (sliderMatch && section === 'header') {
      sliders[parseInt(sliderMatch[1])] = {
        default: parseFloat(sliderMatch[2]),
        min: parseFloat(sliderMatch[3]),
        max: parseFloat(sliderMatch[4]),
        label: sliderMatch[5].trim()
      };
      continue;
    }
    if (trimmed === '@init') { section = 'init'; continue; }
    if (trimmed === '@sample') { section = 'sample'; continue; }
    if (section === 'init') initCode += line + '\n';
    else if (section === 'sample') sampleCode += line + '\n';
  }

  let initAST = null, sampleAST = null;
  try { initAST = parse(tokenize(initCode)); } catch(e) { console.error('EEL2 @init parse error:', e); }
  try { sampleAST = parse(tokenize(sampleCode)); } catch(e) { console.error('EEL2 @sample parse error:', e); }

  return { desc, sliders, initAST, sampleAST };
}

// ============================================================
// EEL2 Interpreter
// ============================================================
class EEL2Runtime {
  constructor(srate) {
    this.vars = {};
    this.memory = new Float64Array(1048576); // 1M entries
    this.memPtr = 0; // 'ad' allocator pointer
    this.functions = {}; // user-defined functions
    this.instanceData = {}; // per-call-site instance storage
    this.callCount = 0;
    this.vars.srate = srate || 44100;
    this.vars.spl0 = 0;
    this.vars.spl1 = 0;
    this.vars.ad = 0;
    // Initialize slider vars
    for (let i = 1; i <= 64; i++) this.vars['slider' + i] = 0;
  }

  getVar(name) {
    if (name === 'ad') return this.memPtr;
    return this.vars[name] ?? 0;
  }

  setVar(name, value) {
    if (name === 'ad') { this.memPtr = value; return value; }
    this.vars[name] = value;
    return value;
  }

  exec(node, localScope) {
    if (!node) return 0;
    switch (node.type) {
      case 'num': return node.value;
      case 'str': return node.value;
      case 'var': {
        const n = node.name;
        if (localScope && n in localScope) return localScope[n];
        return this.getVar(n);
      }
      case 'block': {
        let result = 0;
        for (const s of node.body) result = this.exec(s, localScope);
        return result;
      }
      case 'assign': {
        const val = this.exec(node.value, localScope);
        return this.assignTo(node.target, val, localScope);
      }
      case 'binop': return this.execBinop(node, localScope);
      case 'unary': {
        const v = this.exec(node.expr, localScope);
        if (node.op === '-') return -v;
        if (node.op === '!') return (Math.abs(v) < 1e-10) ? 1 : 0;
        if (node.op === '~') return ~(v | 0);
        return v;
      }
      case 'ternary': {
        const c = this.exec(node.cond, localScope);
        return Math.abs(c) >= 1e-10 ? this.exec(node.then, localScope) : this.exec(node.els, localScope);
      }
      case 'if': {
        const c = this.exec(node.cond, localScope);
        if (Math.abs(c) >= 1e-10) return this.exec(node.then, localScope);
        else if (node.els) return this.exec(node.els, localScope);
        return 0;
      }
      case 'while': {
        let result = 0, safety = 1000000;
        while (safety-- > 0) {
          const c = this.exec(node.cond, localScope);
          if (Math.abs(c) < 1e-10) break;
          result = this.exec(node.body, localScope);
        }
        return result;
      }
      case 'loop': {
        const count = Math.max(0, Math.floor(this.exec(node.count, localScope)));
        let result = 0;
        for (let i = 0; i < count && i < 1000000; i++) {
          result = this.exec(node.body, localScope);
        }
        return result;
      }
      case 'index': {
        const idx = Math.floor(this.exec(node.index, localScope));
        if (node.obj.type === 'var') {
          // variable[index] → memory offset: vars[name] + index
          const base = Math.floor(this.exec(node.obj, localScope));
          const addr = base + idx;
          if (addr >= 0 && addr < this.memory.length) return this.memory[addr];
          return 0;
        }
        // bare memory access
        const base = Math.floor(this.exec(node.obj, localScope));
        const addr = base + idx;
        if (addr >= 0 && addr < this.memory.length) return this.memory[addr];
        return 0;
      }
      case 'call': return this.execCall(node, localScope);
      case 'funcdef': {
        this.functions[node.name] = node;
        return 0;
      }
      default: return 0;
    }
  }

  assignTo(target, val, localScope) {
    if (target.type === 'var') {
      const n = target.name;
      if (localScope && n in localScope) { localScope[n] = val; return val; }
      return this.setVar(n, val);
    }
    if (target.type === 'index') {
      const idx = Math.floor(this.exec(target.index, localScope));
      if (target.obj.type === 'var') {
        const base = Math.floor(this.exec(target.obj, localScope));
        const addr = base + idx;
        if (addr >= 0 && addr < this.memory.length) this.memory[addr] = val;
        return val;
      }
    }
    return val;
  }

  execBinop(node, ls) {
    // Short-circuit for && and ||
    if (node.op === '&&') {
      const l = this.exec(node.left, ls);
      if (Math.abs(l) < 1e-10) return 0;
      return this.exec(node.right, ls) !== 0 ? 1 : 0;
    }
    if (node.op === '||') {
      const l = this.exec(node.left, ls);
      if (Math.abs(l) >= 1e-10) return 1;
      return Math.abs(this.exec(node.right, ls)) >= 1e-10 ? 1 : 0;
    }
    const l = this.exec(node.left, ls);
    const r = this.exec(node.right, ls);
    switch (node.op) {
      case '+': return l + r;
      case '-': return l - r;
      case '*': return l * r;
      case '/': return r !== 0 ? l / r : 0;
      case '%': return r !== 0 ? (l | 0) % (r | 0) : 0;
      case '&': return (l | 0) & (r | 0);
      case '|': return (l | 0) | (r | 0);
      case '^': return (l | 0) ^ (r | 0);
      case '<<': return (l | 0) << (r | 0);
      case '>>': return (l | 0) >> (r | 0);
      case '==': return Math.abs(l - r) < 1e-10 ? 1 : 0;
      case '!=': return Math.abs(l - r) >= 1e-10 ? 1 : 0;
      case '<': return l < r ? 1 : 0;
      case '>': return l > r ? 1 : 0;
      case '<=': return l <= r ? 1 : 0;
      case '>=': return l >= r ? 1 : 0;
      default: return 0;
    }
  }

  execCall(node, localScope) {
    const name = node.name;
    const args = node.args;

    // Built-in math functions
    switch (name) {
      case 'sin': return Math.sin(this.exec(args[0], localScope));
      case 'cos': return Math.cos(this.exec(args[0], localScope));
      case 'tan': return Math.tan(this.exec(args[0], localScope));
      case 'asin': return Math.asin(this.exec(args[0], localScope));
      case 'acos': return Math.acos(this.exec(args[0], localScope));
      case 'atan': return Math.atan(this.exec(args[0], localScope));
      case 'atan2': return Math.atan2(this.exec(args[0], localScope), this.exec(args[1], localScope));
      case 'sinh': return Math.sinh(this.exec(args[0], localScope));
      case 'cosh': return Math.cosh(this.exec(args[0], localScope));
      case 'tanh': return Math.tanh(this.exec(args[0], localScope));
      case 'asinh': return Math.asinh(this.exec(args[0], localScope));
      case 'acosh': return Math.acosh(this.exec(args[0], localScope));
      case 'atanh': return Math.atanh(this.exec(args[0], localScope));
      case 'exp': return Math.exp(this.exec(args[0], localScope));
      case 'log': return Math.log(this.exec(args[0], localScope));
      case 'log10': return Math.log10(this.exec(args[0], localScope));
      case 'sqrt': return Math.sqrt(this.exec(args[0], localScope));
      case 'pow': return Math.pow(this.exec(args[0], localScope), this.exec(args[1], localScope));
      case 'abs': return Math.abs(this.exec(args[0], localScope));
      case 'floor': return Math.floor(this.exec(args[0], localScope));
      case 'ceil': return Math.ceil(this.exec(args[0], localScope));
      case 'round': return Math.round(this.exec(args[0], localScope));
      case 'sign': { const v = this.exec(args[0], localScope); return v > 0 ? 1 : v < 0 ? -1 : 0; }
      case 'rand': return Math.random() * this.exec(args[0], localScope);
      case 'min': return Math.min(this.exec(args[0], localScope), this.exec(args[1], localScope));
      case 'max': return Math.max(this.exec(args[0], localScope), this.exec(args[1], localScope));
      case 'sqr': { const v = this.exec(args[0], localScope); return v * v; }
      case 'hypot': return Math.hypot(this.exec(args[0], localScope), this.exec(args[1], localScope));
      case 'invsqrt': return 1 / Math.sqrt(this.exec(args[0], localScope));

      // Memory
      case 'memcpy': {
        const dest = Math.floor(this.exec(args[0], localScope));
        const src = Math.floor(this.exec(args[1], localScope));
        const len = Math.floor(this.exec(args[2], localScope));
        if (dest >= 0 && src >= 0 && len > 0 && dest + len <= this.memory.length && src + len <= this.memory.length) {
          this.memory.copyWithin(dest, src, src + len);
        }
        return 0;
      }
      case 'memset': {
        const dest = Math.floor(this.exec(args[0], localScope));
        const val = this.exec(args[1], localScope);
        const len = Math.floor(this.exec(args[2], localScope));
        if (dest >= 0 && len > 0 && dest + len <= this.memory.length) {
          this.memory.fill(val, dest, dest + len);
        }
        return 0;
      }

      // Printf → console.log
      case 'printf': {
        if (args.length > 0) {
          const fmt = this.exec(args[0], localScope);
          const vals = args.slice(1).map(a => this.exec(a, localScope));
          console.log('[EEL2]', fmt, ...vals);
        }
        return 0;
      }
    }

    // User-defined function call
    const func = this.functions[name];
    if (func) {
      // Build call-site key for instance vars
      const callSiteKey = name + '_' + (this.callCount++);
      // For method-call syntax like "h1.funcname()", the caller prefix is part of the name
      const dotIdx = name.lastIndexOf('.');
      const instanceKey = dotIdx >= 0 ? name.slice(0, dotIdx) + '.' + name.slice(dotIdx + 1) : name;

      // Set up local scope
      const newScope = {};
      // Params
      for (let i = 0; i < func.params.length; i++) {
        newScope[func.params[i]] = i < args.length ? this.exec(args[i], localScope) : 0;
      }
      // Local vars
      for (const v of func.localVars) newScope[v] = 0;
      // Instance vars - restore from storage
      if (!this.instanceData[instanceKey]) this.instanceData[instanceKey] = {};
      for (const v of func.instanceVars) {
        newScope[v] = this.instanceData[instanceKey][v] ?? 0;
      }

      const result = this.exec(func.body, newScope);

      // Save instance vars back
      for (const v of func.instanceVars) {
        this.instanceData[instanceKey][v] = newScope[v];
      }

      return result;
    }

    // Unknown function — return 0
    return 0;
  }
}

// ============================================================
// AudioWorkletProcessor
// ============================================================
class EEL2Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.runtime = new EEL2Runtime(sampleRate);
    this.sampleAST = null;
    this.enabled = false;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'loadScript') {
        try {
          const parsed = parseEEL2Script(msg.code);
          this.runtime = new EEL2Runtime(sampleRate);
          // Set slider defaults
          for (const [num, info] of Object.entries(parsed.sliders)) {
            this.runtime.setVar('slider' + num, info.default);
          }
          // Run @init
          if (parsed.initAST) {
            this.runtime.exec(parsed.initAST);
          }
          this.sampleAST = parsed.sampleAST;
          this.enabled = true;
          this.port.postMessage({ type: 'loaded', desc: parsed.desc, sliders: parsed.sliders });
        } catch (err) {
          this.port.postMessage({ type: 'error', message: err.message });
        }
      } else if (msg.type === 'setSlider') {
        this.runtime.setVar('slider' + msg.num, msg.value);
      } else if (msg.type === 'enable') {
        this.enabled = msg.value;
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0]) return true;

    if (!this.enabled || !this.sampleAST) {
      // Passthrough
      for (let ch = 0; ch < output.length; ch++) {
        if (input[ch]) output[ch].set(input[ch]);
      }
      return true;
    }

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = output[1] || output[0];

    for (let i = 0; i < inL.length; i++) {
      this.runtime.vars.spl0 = inL[i];
      this.runtime.vars.spl1 = inR[i];
      this.runtime.exec(this.sampleAST);
      outL[i] = this.runtime.vars.spl0;
      outR[i] = this.runtime.vars.spl1;
    }

    return true;
  }
}

registerProcessor('eel2-processor', EEL2Processor);
