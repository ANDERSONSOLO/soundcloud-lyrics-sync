# Changelog

## [1.3.0] - 2026-11-29

- Expanded Genius discovery to up to 10 search queries and 10 results per query.
- Added more title/artist hypotheses and transliteration for Cyrillic titles.
- Increased the number of candidate pages checked before search gives up.
- Expanded LRCLIB fallback candidate checks while retaining title/artist matching.
- Preserved the v1.2.0 saved brain format.
- Increased the training replay buffer to 1,800 examples.
- Added safer learning steps, bounded gradients, and expanded popup learning statistics.
- Added automated tests for the v1.3 ranker and transliterated search.

