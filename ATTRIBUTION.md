# Attribution

This package contains code derived from two MIT-licensed projects. Both
notices are reproduced in full below, as the MIT license requires.

## lib/reduce.js

Structure-aware compression, taken verbatim from
[dsh-plugin-save-token](https://github.com/playwithai/dsh-plugin-save-token)
v2.4.1 (`src/compress.js`), plus an adapter appended at the end of the file.
`lib/reduce.js` lines 1–621 are byte-identical to the upstream source.

```
MIT License

Copyright (c) 2026 PlayWithAI
```

## lib/trim.js

Send-time request trimming, taken verbatim from
[DaVinci-2nd/dsh-context-saver](https://github.com/DaVinci-2nd/dsh-context-saver)
(`src/trim.js`). The only edit is a JSDoc type reference retargeted from the
upstream `./settings.js` (which this package does not ship) to a local
`TrimSettings` typedef.

```
MIT License

Copyright (c) 2026 DaVinci-2nd
```

## MIT license text

Both notices above are governed by the same license terms:

```
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
