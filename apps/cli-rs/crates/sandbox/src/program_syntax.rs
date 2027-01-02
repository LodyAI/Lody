#![forbid(unsafe_code)]

//! Lexical and structural validator matching Stable's Acorn-based `conditionSource()`
//! (`apps/cli/src/automations/programs/codemode.ts`): accepts a single JavaScript
//! `ExpressionStatement` whose expression is an `ArrowFunctionExpression` or
//! `FunctionExpression` (optionally parenthesized, with leading/trailing whitespace,
//! comments, and at most one trailing semicolon), and rejects declarations, multiple
//! statements, IIFEs, comma/sequence expressions, and non-function expressions
//! without executing user code.

use lody_ports::{PortError, PortErrorKind, PortResult};
use std::borrow::Cow;

const MUST_BE_FUNCTION_ERR: &str = "AUTOMATION_PROGRAM_MUST_BE_FUNCTION";

fn must_be_function() -> PortError {
    PortError::new(PortErrorKind::InvalidInput, MUST_BE_FUNCTION_ERR)
}

fn syntax_err(msg: impl Into<String>) -> PortError {
    PortError::new(PortErrorKind::InvalidInput, msg.into())
}

fn is_line_terminator(ch: char) -> bool {
    matches!(ch, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn is_js_whitespace(ch: char) -> bool {
    // Match ECMAScript WhiteSpace + LineTerminator (excluding BOM U+FEFF, which Acorn rejects).
    ch != '\u{FEFF}' && (ch.is_whitespace() || matches!(ch, '\u{000B}' | '\u{000C}' | '\u{00A0}'))
}

fn is_ident_start(ch: char) -> bool {
    ch == '$' || ch == '_' || ch == '\\' || ch.is_alphabetic()
}

fn is_ident_part(ch: char) -> bool {
    is_ident_start(ch) || ch.is_numeric() || matches!(ch, '\u{200C}' | '\u{200D}')
}

fn is_disallowed_arrow_param_keyword(ident: &str) -> bool {
    matches!(
        ident,
        "break"
            | "case"
            | "catch"
            | "class"
            | "const"
            | "continue"
            | "debugger"
            | "default"
            | "delete"
            | "do"
            | "else"
            | "enum"
            | "export"
            | "extends"
            | "false"
            | "finally"
            | "for"
            | "function"
            | "if"
            | "import"
            | "in"
            | "instanceof"
            | "new"
            | "null"
            | "return"
            | "super"
            | "switch"
            | "this"
            | "throw"
            | "true"
            | "try"
            | "typeof"
            | "var"
            | "void"
            | "while"
            | "with"
    )
}

fn keyword_expects_expr_after(ident: &str) -> bool {
    matches!(
        ident,
        "return"
            | "throw"
            | "case"
            | "delete"
            | "void"
            | "typeof"
            | "new"
            | "in"
            | "instanceof"
            | "of"
            | "await"
            | "yield"
            | "else"
            | "do"
    )
}

struct Scanner<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Scanner<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn is_eof(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    fn peek_char(&self) -> Option<char> {
        self.src[self.pos..].chars().next()
    }

    fn rest(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn starts_with(&self, pat: &str) -> bool {
        self.rest().starts_with(pat)
    }

    fn advance_char(&mut self) -> Option<char> {
        let ch = self.peek_char()?;
        self.pos += ch.len_utf8();
        Some(ch)
    }

    /// Skips JS whitespace and `//` / `/* */` comments. Returns `true` if any
    /// line terminator was crossed (needed for `[no LineTerminator here]` checks).
    fn skip_trivia(&mut self) -> PortResult<bool> {
        let mut saw_newline = false;
        loop {
            if let Some(ch) = self.peek_char() {
                if is_js_whitespace(ch) {
                    if is_line_terminator(ch) {
                        saw_newline = true;
                    }
                    self.pos += ch.len_utf8();
                    continue;
                }
                if self.starts_with("//") {
                    self.pos += 2;
                    while let Some(c) = self.peek_char() {
                        if is_line_terminator(c) {
                            saw_newline = true;
                            self.pos += c.len_utf8();
                            break;
                        }
                        self.pos += c.len_utf8();
                    }
                    continue;
                }
                if self.starts_with("/*") {
                    self.pos += 2;
                    let mut closed = false;
                    while !self.is_eof() {
                        if self.starts_with("*/") {
                            self.pos += 2;
                            closed = true;
                            break;
                        }
                        if let Some(c) = self.advance_char()
                            && is_line_terminator(c)
                        {
                            saw_newline = true;
                        }
                    }
                    if !closed {
                        return Err(syntax_err("Unterminated block comment"));
                    }
                    continue;
                }
            }
            break;
        }
        Ok(saw_newline)
    }

    fn read_ident(&mut self) -> Option<&'a str> {
        let start = self.pos;
        let first = self.peek_char()?;
        if !is_ident_start(first) {
            return None;
        }
        self.pos += first.len_utf8();
        while let Some(ch) = self.peek_char() {
            if is_ident_part(ch) {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
        Some(&self.src[start..self.pos])
    }

    fn skip_string(&mut self, quote: char) -> PortResult<()> {
        debug_assert_eq!(self.peek_char(), Some(quote));
        self.pos += quote.len_utf8();
        while let Some(ch) = self.advance_char() {
            if ch == '\\' {
                if self.is_eof() {
                    return Err(syntax_err("Unterminated string escape"));
                }
                if let Some(esc) = self.advance_char()
                    && esc == '\r'
                    && self.peek_char() == Some('\n')
                {
                    self.pos += 1;
                }
                continue;
            }
            if ch == quote {
                return Ok(());
            }
            if ch == '\n' || ch == '\r' {
                return Err(syntax_err("Unterminated string literal"));
            }
        }
        Err(syntax_err("Unterminated string literal"))
    }

    fn skip_regex(&mut self) -> PortResult<()> {
        debug_assert_eq!(self.peek_char(), Some('/'));
        self.pos += 1;
        let mut in_class = false;
        while let Some(ch) = self.advance_char() {
            if ch == '\\' {
                if let Some(esc) = self.advance_char() {
                    if is_line_terminator(esc) {
                        return Err(syntax_err("Unterminated regular expression literal"));
                    }
                    continue;
                }
                return Err(syntax_err("Unterminated regular expression literal"));
            }
            if is_line_terminator(ch) {
                return Err(syntax_err("Unterminated regular expression literal"));
            }
            if ch == '[' {
                in_class = true;
            } else if ch == ']' {
                in_class = false;
            } else if ch == '/' && !in_class {
                while let Some(flag) = self.peek_char() {
                    if is_ident_part(flag) {
                        self.pos += flag.len_utf8();
                    } else {
                        break;
                    }
                }
                return Ok(());
            }
        }
        Err(syntax_err("Unterminated regular expression literal"))
    }

    fn skip_template(&mut self) -> PortResult<()> {
        debug_assert_eq!(self.peek_char(), Some('`'));
        self.pos += 1;
        while let Some(ch) = self.advance_char() {
            if ch == '\\' {
                if self.is_eof() {
                    return Err(syntax_err("Unterminated template escape"));
                }
                self.advance_char();
                continue;
            }
            if ch == '`' {
                return Ok(());
            }
            if ch == '$' && self.peek_char() == Some('{') {
                self.skip_balanced('{', '}')?;
            }
        }
        Err(syntax_err("Unterminated template literal"))
    }

    fn skip_number(&mut self) {
        while let Some(ch) = self.peek_char() {
            if ch.is_ascii_alphanumeric() || ch == '_' || ch == '.' {
                self.pos += ch.len_utf8();
                if matches!(ch, 'e' | 'E') && matches!(self.peek_char(), Some('+' | '-')) {
                    self.pos += 1;
                }
            } else {
                break;
            }
        }
    }

    /// Scans one JS token inside an expression/block, advancing past comments,
    /// strings, templates, regexes, numbers, identifiers, or punctuation, and
    /// updating `expect_expr` for regex-vs-division disambiguation.
    fn skip_balanced(&mut self, open: char, close: char) -> PortResult<()> {
        if self.peek_char() != Some(open) {
            return Err(syntax_err(format!("Expected '{open}'")));
        }
        self.pos += open.len_utf8();
        let mut expect_expr = true;
        loop {
            self.skip_trivia()?;
            let Some(ch) = self.peek_char() else {
                return Err(syntax_err(format!("Unclosed '{open}'")));
            };
            if ch == close {
                self.pos += close.len_utf8();
                return Ok(());
            }
            expect_expr = self.skip_one_inner_token(expect_expr)?;
        }
    }

    fn skip_one_inner_token(&mut self, expect_expr: bool) -> PortResult<bool> {
        let Some(ch) = self.peek_char() else {
            return Ok(expect_expr);
        };
        match ch {
            '(' => {
                self.skip_balanced('(', ')')?;
                Ok(false)
            }
            '[' => {
                self.skip_balanced('[', ']')?;
                Ok(false)
            }
            '{' => {
                self.skip_balanced('{', '}')?;
                Ok(true)
            }
            '\'' | '"' => {
                self.skip_string(ch)?;
                Ok(false)
            }
            '`' => {
                self.skip_template()?;
                Ok(false)
            }
            '/' => {
                if expect_expr {
                    self.skip_regex()?;
                    Ok(false)
                } else {
                    self.pos += 1;
                    if self.peek_char() == Some('=') {
                        self.pos += 1;
                    }
                    Ok(true)
                }
            }
            c if c.is_ascii_digit() => {
                self.skip_number();
                Ok(false)
            }
            c if is_ident_start(c) => {
                let ident = self.read_ident().unwrap_or("");
                Ok(keyword_expects_expr_after(ident))
            }
            ')' | ']' | '}' => Err(syntax_err(format!("Unexpected token '{ch}'"))),
            _ => {
                if self.starts_with("=>") {
                    self.pos += 2;
                    return Ok(true);
                }
                if self.starts_with("++") || self.starts_with("--") {
                    self.pos += 2;
                    return Ok(expect_expr);
                }
                if self.starts_with("...") {
                    self.pos += 3;
                    return Ok(true);
                }
                self.pos += ch.len_utf8();
                Ok(true)
            }
        }
    }

    fn expect_end(&mut self, allow_trailing_semi: bool) -> PortResult<()> {
        self.skip_trivia()?;
        if allow_trailing_semi && self.peek_char() == Some(';') {
            self.pos += 1;
            self.skip_trivia()?;
        }
        if self.is_eof() {
            Ok(())
        } else {
            Err(must_be_function())
        }
    }

    fn parse_function_tail(&mut self, allow_trailing_semi: bool) -> PortResult<usize> {
        self.skip_trivia()?;
        if self.peek_char() == Some('*') {
            self.pos += 1;
            self.skip_trivia()?;
        }
        if self.peek_char().is_some_and(is_ident_start) {
            let _name = self.read_ident();
            self.skip_trivia()?;
        }
        if self.peek_char() != Some('(') {
            return Err(syntax_err("Expected '(' in function expression"));
        }
        self.skip_balanced('(', ')')?;
        self.skip_trivia()?;
        if self.peek_char() != Some('{') {
            return Err(syntax_err("Expected '{' in function expression"));
        }
        self.skip_balanced('{', '}')?;
        let end = self.pos;
        self.expect_end(allow_trailing_semi)?;
        Ok(end)
    }

    fn parse_arrow_body(&mut self, allow_trailing_semi: bool) -> PortResult<usize> {
        self.skip_trivia()?;
        let body_start = self.pos;
        let Some(first) = self.peek_char() else {
            return Err(syntax_err("Unexpected end of arrow function body"));
        };
        if first == '{' {
            self.skip_balanced('{', '}')?;
            let end = self.pos;
            self.expect_end(allow_trailing_semi)?;
            return Ok(end);
        }

        // Concise arrow expression body (`=> AssignmentExpression`):
        // Reject depth-0 commas (which create a SequenceExpression outside the arrow),
        // and allow at most one depth-0 trailing semicolon followed only by trivia + EOF.
        let mut expect_expr = true;
        let mut last_token_end = body_start;
        loop {
            self.skip_trivia()?;
            let Some(ch) = self.peek_char() else {
                break;
            };
            if ch == ',' {
                return Err(must_be_function());
            }
            if ch == ';' {
                if !allow_trailing_semi || last_token_end == body_start {
                    return Err(must_be_function());
                }
                self.pos += 1;
                self.skip_trivia()?;
                if !self.is_eof() {
                    return Err(must_be_function());
                }
                return Ok(last_token_end);
            }
            expect_expr = self.skip_one_inner_token(expect_expr)?;
            last_token_end = self.pos;
        }
        if last_token_end == body_start {
            return Err(syntax_err("Empty arrow function body"));
        }
        Ok(last_token_end)
    }

    fn parse_single_function_expr(
        &mut self,
        allow_trailing_semi: bool,
        allow_bare_function: bool,
    ) -> PortResult<Cow<'a, str>> {
        self.skip_trivia()?;
        let expr_start = self.pos;
        let Some(first) = self.peek_char() else {
            return Err(must_be_function());
        };

        if first == '(' {
            let open_pos = self.pos;
            self.skip_balanced('(', ')')?;
            let close_end = self.pos;
            let saw_nl_before_arrow = self.skip_trivia()?;
            if self.starts_with("=>") {
                if saw_nl_before_arrow {
                    return Err(syntax_err("Unexpected line terminator before '=>'"));
                }
                self.pos += 2;
                let expr_end = self.parse_arrow_body(allow_trailing_semi)?;
                return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
            }
            // Parenthesized expression: validate interior as a single function expression
            // (with bare `function` allowed inside parens and no trailing semicolon inside parens),
            // and reject any postfix tokens like `(...)()`, `(...) || ...`, or multiple statements.
            let inner = &self.src[open_pos + 1..close_end - 1];
            let mut inner_scanner = Scanner::new(inner);
            let normalized_inner = inner_scanner.parse_single_function_expr(false, true)?;
            self.pos = close_end;
            self.expect_end(allow_trailing_semi)?;
            return Ok(match normalized_inner {
                Cow::Borrowed(_) => Cow::Borrowed(&self.src[expr_start..close_end]),
                Cow::Owned(rewritten) => Cow::Owned(format!("({rewritten})")),
            });
        }

        if is_ident_start(first) {
            let ident = self.read_ident().unwrap_or("");
            if ident == "function" {
                if !allow_bare_function {
                    // Unparenthesized `function ...` in Script goal is a FunctionDeclaration,
                    // which Stable's Acorn `conditionSource()` rejects.
                    return Err(must_be_function());
                }
                let expr_end = self.parse_function_tail(allow_trailing_semi)?;
                return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
            }

            if ident == "async" {
                let ident_end = self.pos;
                let saw_nl = self.skip_trivia()?;
                if self.starts_with("=>") {
                    if saw_nl {
                        return Err(syntax_err("Unexpected line terminator before '=>'"));
                    }
                    self.pos += 2;
                    let expr_end = self.parse_arrow_body(allow_trailing_semi)?;
                    // Upstream QuickJS `js_parse_assign_expr2` falls past `TOK_ARROW` after
                    // rewinding pseudo-keyword `async`; parenthesizing `(async) => ...`
                    // preserves identical JS semantics while matching Acorn/V8.
                    return Ok(Cow::Owned(format!(
                        "(async){}",
                        &self.src[ident_end..expr_end]
                    )));
                }
                if saw_nl {
                    return Err(syntax_err("Unexpected line terminator after 'async'"));
                }
                match self.peek_char() {
                    Some('(') => {
                        self.skip_balanced('(', ')')?;
                        let saw_nl_arrow = self.skip_trivia()?;
                        if !self.starts_with("=>") || saw_nl_arrow {
                            return Err(must_be_function());
                        }
                        self.pos += 2;
                        let expr_end = self.parse_arrow_body(allow_trailing_semi)?;
                        return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
                    }
                    Some(c) if is_ident_start(c) => {
                        let next_ident = self.read_ident().unwrap_or("");
                        if next_ident == "function" {
                            if !allow_bare_function {
                                return Err(must_be_function());
                            }
                            let expr_end = self.parse_function_tail(allow_trailing_semi)?;
                            return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
                        }
                        if is_disallowed_arrow_param_keyword(next_ident) {
                            return Err(must_be_function());
                        }
                        let saw_nl_arrow = self.skip_trivia()?;
                        if !self.starts_with("=>") || saw_nl_arrow {
                            return Err(must_be_function());
                        }
                        self.pos += 2;
                        let expr_end = self.parse_arrow_body(allow_trailing_semi)?;
                        return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
                    }
                    _ => return Err(must_be_function()),
                }
            }

            if is_disallowed_arrow_param_keyword(ident) {
                return Err(must_be_function());
            }
            let saw_nl = self.skip_trivia()?;
            if !self.starts_with("=>") || saw_nl {
                return Err(must_be_function());
            }
            self.pos += 2;
            let expr_end = self.parse_arrow_body(allow_trailing_semi)?;
            return Ok(Cow::Borrowed(&self.src[expr_start..expr_end]));
        }

        Err(must_be_function())
    }
}

/// Validates that `source` is a single JS `ExpressionStatement` containing an
/// `ArrowFunctionExpression` or `FunctionExpression` (matching Stable Acorn's
/// `conditionSource()`), returning the trimmed expression without any trailing
/// semicolon or outer comments/whitespace.
pub(crate) fn extract_condition_expression(source: &str) -> PortResult<Cow<'_, str>> {
    let mut scanner = Scanner::new(source);
    scanner.parse_single_function_expr(true, false)
}
