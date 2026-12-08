# Python

- Manage dependencies and virtualenvs with `uv` (`uv sync --locked`, `uv run --no-sync`), never ad-hoc `pip install`.
- Lint and format with `ruff` (enabling `RUF100` to catch stale `# noqa`) and type-check with `pyright` (`reportUnnecessaryTypeIgnoreComment = "error"`).
- Configure `pytest` with `asyncio_mode = "auto"` and a `pytest-timeout` bound so hung tests fail with a traceback; audit locked dependencies with `pip-audit`.
- Ship `py.typed` in typed packages, and mock time or await events in unit tests rather than sleeping on the host clock.
