# Job Hunt Board

A static, phone-first job tracker built with plain HTML, CSS and JavaScript. No build step, no dependencies, no server, no analytics and no external requests. Your data stays in your own browser's local storage.

![Job Hunt Board on a phone, showing the example postings](screenshot-phone.png)

**Sample data only.** The board ships with four clearly labelled fictional example postings (`examples/fake-postings.json`). All companies, towns and links in them are made up.

## Run it

Open `index.html` in a current browser. The first visit loads the example postings. Changes are saved in that browser and device; use **Export** before moving devices.

## Features

- Add, edit and delete postings (delete asks for confirmation). Track status: Found, Applying, Applied, Interview, Offer, Passed/No.
- Filter by status. Cards are sorted by upcoming deadlines (soonest first), then postings without a deadline, then past deadlines. Past postings are greyed out.
- Pay low, pay high and **Pay floor** are yearly dollar amounts ($/yr). A posting is flagged when its low pay is below the floor.
- **Clear examples** removes only the example postings.
- **Export** downloads the board as JSON. **Import** validates the file and merges it after showing add/update counts. Matching is by id, or by link and title when there is no id. Fields missing from an imported posting are kept from the existing one.
- Bad input is rejected safely: invalid JSON, `javascript:` links, and deadlines that are not real `YYYY-MM-DD` dates leave the board unchanged. Imported text is shown as text, never run as HTML or script.
- If the browser cannot save (for example storage is full), the app says so and keeps the previous board.

## Storage

The localStorage key is `jobHuntBoard.v1`. Export gives JSON shaped like `examples/fake-postings.json`:

```json
{
  "settings": { "payFloor": 60000 },
  "postings": [
    {
      "id": "ex-1",
      "title": "Example QC Inspector",
      "company": "Example Co",
      "town": "Exampletown",
      "payLow": 52000,
      "payHigh": 64000,
      "deadline": "2026-12-16",
      "link": "https://example.com/jobs/ex-1",
      "notes": "Example posting. Closes soon.",
      "status": "Found",
      "example": true
    }
  ]
}
```

To change the example postings, edit the JSON block with id `seed` in `index.html` and keep `examples/fake-postings.json` in step. Use only fictional data and `https://example.com/` style links.

## Tests

Both need Node.js and `/usr/bin/google-chrome`. Nothing is installed.

```sh
node scripts/selfcheck.mjs   # quick self-check; writes screenshots to evidence/
node test/verify.mjs         # fuller browser check, 62 checks; writes test-output/
```

`test/verify.mjs` covers sorting, filters, the pay floor, add/edit/delete, export and merge import, bad imports, script-injection attempts, unreadable saved data, and save failures.

## Files

- `index.html`: the whole app (HTML, CSS and JavaScript in one file).
- `examples/fake-postings.json`: the fictional example postings.
- `scripts/selfcheck.mjs`, `test/verify.mjs`: browser tests.
- `screenshot-phone.png`: phone view with the example postings.

## License

MIT. See `LICENSE`.
