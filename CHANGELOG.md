# Changelog

## 17.2.0-alpha.3 - Unreleased

- Connecting to a target over `/dev/remote` no longer logs "get_tty_state failed: Not a tty" and
  "set_tty_state failed: Not a tty", and a `set serial baud` before it no longer fails the
  connect, the device takes the terminal settings GDB asks.

## 17.2.0-alpha.2 - 2026/12/03

- GDB converts text with the C library's iconv, so the first symbol lookup no longer warns "could
  not convert ... from the host encoding (ISO-8859-1) to UTF-32", the host and target charsets are
  UTF-8, and a UTF-8 string prints as it is rather than as octal escapes. Still no source patch.

## 17.2.0-alpha.1 - 2026/11/26

- First release: GNU GDB 17.2 for `arm-none-eabi`, compiled to WebAssembly with Emscripten 6.0.13
  and no source patch, with GMP 6.3.0, MPFR 4.2.2 and Expat 2.10.0. One build runs in a browser's
  workers and in Node.
- `startGdb()` runs it on your program and command line, with its standard input, its output and its
  remote connection to a GDB server, and `hasJspi()` says whether the host can. In Node it loads
  GDB's files itself; in a browser the page passes them. GDB's output arrives as it is written,
  its prompt included, and is never paged.
- `example/` holds GDB's console for a terminal and for a page.
- Each GitHub release carries the source of GDB and the three libraries, as built.
