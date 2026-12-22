# Python

## Contents

- Unit tests: what to pick
- E2e tests: what to pick
- Set up pytest
- Set up e2e tests
- Traps

## Unit tests: what to pick

| The package | Pick | Why |
|---|---|---|
| Django | pytest with `pytest-django` | pytest's fixtures, with Django's test database and settings handled |
| Everything else | pytest | the standard runner: plain `assert`, fixtures, tables of cases |

Alternative to offer: `unittest`, when the project may not add dependencies.

Add `pytest-asyncio` only when the code under test is async and the project does not have `anyio`'s
plugin already (FastAPI and httpx bring it).

## E2e tests: what to pick

| The surface | Pick | Why |
|---|---|---|
| Web pages, served by Python | `pytest-playwright` | a real browser from the same runner and fixtures |
| Web pages, from a JavaScript front end in the same repository | Playwright in that package, see [web-node.md](web-node.md) | the tests live with the pages |
| An HTTP API | pytest and `httpx` against the running server | proves the real startup, routes and settings |
| A command line | pytest running the installed command | the same |

`TestClient` and Django's test client call the app inside the test process. They suit integration
tests, and do not prove that the app starts.

## Set up pytest

1. Add the development dependencies with the project's tool: `uv add --dev`, `poetry add --group dev`,
   or its development requirements file.
2. Configure it in `pyproject.toml`, or in the `pytest.ini` or `setup.cfg` the project already uses:

   ```toml
   [tool.pytest.ini_options]
   testpaths = ["tests/unit"]
   addopts = ["--strict-markers", "--strict-config", "--import-mode=importlib"]
   xfail_strict = true
   filterwarnings = ["error"]
   ```

   - `testpaths` holds the unit tests only, so plain `pytest` never starts the app.
   - `filterwarnings = ["error"]` suits a new project. When the existing dependencies already warn, leave
     it out and say so.
   - Django also needs `DJANGO_SETTINGS_MODULE`, set to settings meant for tests.
3. Put unit tests in `tests/unit/` and e2e tests in `tests/e2e/`.
4. Commands: `pytest` and `pytest {FILE}`, run through the project's tool, such as `uv run pytest`.

## Set up e2e tests

1. Add `httpx`, which the fixture below uses. For pages also add `pytest-playwright`, then run
   `playwright install chromium`.
2. In `tests/e2e/conftest.py`, start the real server once for the run and hand out its address:

   ```python
   import socket
   import subprocess
   import sys
   import time
   from collections.abc import Iterator

   import httpx
   import pytest

   START_DEADLINE_SECONDS = 20


   def free_port() -> int:
       with socket.socket() as sock:
           sock.bind(("127.0.0.1", 0))
           return int(sock.getsockname()[1])


   def wait_until_ready(url: str, process: subprocess.Popen[bytes]) -> None:
       deadline = time.monotonic() + START_DEADLINE_SECONDS
       while time.monotonic() < deadline:
           if process.poll() is not None:
               raise RuntimeError(f"the app exited with code {process.returncode} before it was ready")
           try:
               if httpx.get(url).is_success:
                   return
           except httpx.TransportError:
               pass
           time.sleep(0.1)
       raise TimeoutError(f"{url} did not answer within {START_DEADLINE_SECONDS}s")


   # Named base_url so that pytest-playwright's page opens relative paths against it.
   @pytest.fixture(scope="session")
   def base_url() -> Iterator[str]:
       port = free_port()
       url = f"http://127.0.0.1:{port}"
       process = subprocess.Popen(
           [sys.executable, "-m", "uvicorn", "PACKAGE.main:app", "--host", "127.0.0.1", "--port", str(port)]
       )
       try:
           wait_until_ready(f"{url}/health", process)
           yield url
       finally:
           process.terminate()
           try:
               process.wait(timeout=10)
           except subprocess.TimeoutExpired:
               process.kill()
               process.wait()
   ```

   Use the project's own start command, and a route that answers without signing in. When that
   command starts children of its own, such as a reloader or workers, pass `start_new_session=True` and
   stop the group with `os.killpg`.
3. A database the app needs is made for the run: a temporary SQLite file, or a container started by the
   same fixture. Never the one in `.env`.
4. Command: `pytest tests/e2e`.

## Traps

- **Tests import a stale or missing package.** Install the project itself into its environment (`uv sync`,
  `pip install -e .`), rather than changing `sys.path` or adding `pythonpath`.
- **Two test files with one name** clash under pytest's default import mode. `--import-mode=importlib`
  ends that, and then shared helpers belong in `conftest.py` fixtures, since test files cannot import
  each other.
- **`.env` is loaded on import** in many apps, which points tests at live services. Set the test values in
  the environment of the server the fixture starts, and before the import for unit tests.
