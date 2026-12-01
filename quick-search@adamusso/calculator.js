// SPDX-License-Identifier: GPL-2.0-or-later
//
// Small, safe calculator for the result card at the top of the results.
// No eval(): a recursive descent parser, so nothing is ever executed.
//
// Supports + - * / % ^ ! and parentheses, × ÷ · as aliases, decimal comma or
// point (3,5 = 3.5), the functions sqrt, cbrt, abs, sin, cos, tan, asin,
// acos, atan, ln, log (base 10), exp, round, floor, ceil, min, max, pow and
// the constants pi, π, e. Function arguments are separated by ";" because
// the comma is a decimal separator.

const FUNCTIONS = {
    sqrt: Math.sqrt,
    cbrt: Math.cbrt,
    abs: Math.abs,
    sin: Math.sin,
    cos: Math.cos,
    tan: Math.tan,
    asin: Math.asin,
    acos: Math.acos,
    atan: Math.atan,
    ln: Math.log,
    log: Math.log10,
    exp: Math.exp,
    round: Math.round,
    floor: Math.floor,
    ceil: Math.ceil,
    min: Math.min,
    max: Math.max,
    pow: Math.pow,
};

const CONSTANTS = {
    pi: Math.PI,
    'π': Math.PI,
    e: Math.E,
};

const OPERATORS = '+-*/%^!()×÷·;';

function tokenize(text) {
    const tokens = [];
    let i = 0;

    while (i < text.length) {
        const ch = text[i];

        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        // Number; a decimal point or comma only between digits
        if (/[0-9.]/.test(ch)) {
            let j = i;
            let num = '';
            while (j < text.length) {
                const c = text[j];
                if (/[0-9]/.test(c)) {
                    num += c;
                } else if ((c === '.' || c === ',') && /[0-9]/.test(text[j + 1] ?? '') &&
                           !num.includes('.')) {
                    num += '.';
                } else {
                    break;
                }
                j++;
            }
            // Exponent: 1e6, 2.5e-3
            if (/[eE]/.test(text[j] ?? '') && /[-+0-9]/.test(text[j + 1] ?? '')) {
                let k = j + 1;
                let exp = 'e';
                if (/[-+]/.test(text[k])) {
                    exp += text[k];
                    k++;
                }
                if (/[0-9]/.test(text[k] ?? '')) {
                    while (/[0-9]/.test(text[k] ?? ''))
                        exp += text[k++];
                    num += exp;
                    j = k;
                }
            }
            if (num === '' || num === '.')
                return null;
            tokens.push({type: 'num', value: parseFloat(num)});
            i = j;
            continue;
        }

        if (/[a-zA-Zπ]/.test(ch)) {
            let j = i;
            while (j < text.length && /[a-zA-Zπ0-9]/.test(text[j]))
                j++;
            tokens.push({type: 'id', value: text.slice(i, j).toLowerCase()});
            i = j;
            continue;
        }

        if (OPERATORS.includes(ch)) {
            let op = ch;
            if (op === '×' || op === '·')
                op = '*';
            else if (op === '÷')
                op = '/';
            tokens.push({type: 'op', value: op});
            i++;
            continue;
        }

        // Unknown character -> not an expression
        return null;
    }

    // ** -> ^
    for (let k = 0; k + 1 < tokens.length; k++) {
        if (tokens[k].type === 'op' && tokens[k].value === '*' &&
            tokens[k + 1].type === 'op' && tokens[k + 1].value === '*') {
            tokens.splice(k, 2, {type: 'op', value: '^'});
        }
    }

    return tokens;
}

class Parser {
    constructor(tokens) {
        this._tokens = tokens;
        this._pos = 0;
        this.usedOperator = false;
    }

    _peek() {
        return this._tokens[this._pos];
    }

    _isOp(value) {
        const t = this._peek();
        return t && t.type === 'op' && t.value === value;
    }

    _expectOp(value) {
        if (!this._isOp(value))
            throw new Error(`expected ${value}`);
        this._pos++;
    }

    parse() {
        const value = this._expression();
        if (this._pos !== this._tokens.length)
            throw new Error('trailing input');
        return value;
    }

    // expression := term (('+' | '-') term)*
    _expression() {
        let value = this._term();
        while (this._isOp('+') || this._isOp('-')) {
            const op = this._tokens[this._pos++].value;
            const rhs = this._term();
            value = op === '+' ? value + rhs : value - rhs;
            this.usedOperator = true;
        }
        return value;
    }

    // term := unary (('*' | '/' | '%') unary)*
    _term() {
        let value = this._unary();
        while (this._isOp('*') || this._isOp('/') || this._isOp('%')) {
            const op = this._tokens[this._pos++].value;
            const rhs = this._unary();
            if (op === '*')
                value *= rhs;
            else if (op === '/')
                value /= rhs;
            else
                value %= rhs;
            this.usedOperator = true;
        }
        return value;
    }

    // unary := ('-' | '+') unary | power   (so -2^2 = -4)
    _unary() {
        if (this._isOp('-')) {
            this._pos++;
            return -this._unary();
        }
        if (this._isOp('+')) {
            this._pos++;
            return this._unary();
        }
        return this._power();
    }

    // power := postfix ('^' unary)?   (right associative)
    _power() {
        const base = this._postfix();
        if (this._isOp('^')) {
            this._pos++;
            this.usedOperator = true;
            return Math.pow(base, this._unary());
        }
        return base;
    }

    // postfix := primary '!'*
    _postfix() {
        let value = this._primary();
        while (this._isOp('!')) {
            this._pos++;
            this.usedOperator = true;
            value = factorial(value);
        }
        return value;
    }

    _primary() {
        const t = this._peek();
        if (!t)
            throw new Error('unexpected end');

        if (t.type === 'num') {
            this._pos++;
            return t.value;
        }

        if (this._isOp('(')) {
            this._pos++;
            const value = this._expression();
            this._expectOp(')');
            return value;
        }

        if (t.type === 'id') {
            this._pos++;
            if (t.value in FUNCTIONS && this._isOp('(')) {
                this._pos++;
                const args = [this._expression()];
                while (this._isOp(';')) {
                    this._pos++;
                    args.push(this._expression());
                }
                this._expectOp(')');
                this.usedOperator = true;
                return FUNCTIONS[t.value](...args);
            }
            if (t.value in CONSTANTS)
                return CONSTANTS[t.value];
        }

        throw new Error(`unexpected token ${t.value}`);
    }
}

function factorial(n) {
    if (!Number.isInteger(n) || n < 0 || n > 170)
        return NaN;
    let r = 1;
    for (let i = 2; i <= n; i++)
        r *= i;
    return r;
}

/**
 * Formats a result without tails like 0.30000000000000004.
 *
 * @param {number} value
 * @returns {string}
 */
export function formatNumber(value) {
    if (Object.is(value, -0))
        value = 0;
    if (Number.isInteger(value) && Math.abs(value) < 1e15)
        return String(value);

    const abs = Math.abs(value);
    if (abs !== 0 && (abs >= 1e15 || abs < 1e-9))
        return value.toExponential(8).replace(/\.?0+e/, 'e');

    return String(parseFloat(value.toPrecision(12)));
}

/**
 * Evaluates the text as an expression. Returns null when it is not one; a
 * lone number or word (e.g. "e" while typing "evince") does not count, so
 * the calculator does not pop up during normal searches.
 *
 * @param {string} text
 * @returns {?number}
 */
export function evaluate(text) {
    text = text.trim().replace(/^=/, '').replace(/=$/, '').trim();
    if (!text || !/[0-9π]|pi/i.test(text))
        return null;

    const tokens = tokenize(text);
    if (!tokens || tokens.length < 2)
        return null;

    try {
        const parser = new Parser(tokens);
        const value = parser.parse();
        if (!parser.usedOperator || !Number.isFinite(value))
            return null;
        return value;
    } catch {
        return null;
    }
}
