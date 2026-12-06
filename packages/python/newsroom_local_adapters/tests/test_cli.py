from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from newsroom_local_adapters.cli import create_document, extract_article


def test_create_document_writes_docx_and_markdown(tmp_path: Path):
    result = create_document(
        {
            "draftId": "draft-news-1",
            "title": "Guion - Jugador - Tema",
            "content": "Primer parrafo.\n\nSegundo parrafo.",
            "pronunciation": "Primer parrafo con fonetica.",
            "root": str(tmp_path),
        }
    )

    assert result["doc_id"].startswith("doc-")
    assert result["content_type"].endswith("wordprocessingml.document")
    docx_path = Path(result["docx_path"])
    markdown_path = Path(result["markdown_path"])
    assert docx_path.is_file() and docx_path.stat().st_size > 0
    assert docx_path.read_bytes().startswith(b"PK")
    assert markdown_path.read_text(encoding="utf-8").startswith("# Guion - Jugador - Tema")
    assert "Pronunciación para locución" in markdown_path.read_text(encoding="utf-8")


def test_create_document_rejects_empty_content(tmp_path: Path):
    with pytest.raises(RuntimeError, match="document_content_empty"):
        create_document({"title": "Vacio", "content": "", "root": str(tmp_path)})


def test_cli_unknown_command_returns_json_error():
    completed = subprocess.run(
        [sys.executable, "-m", "newsroom_local_adapters.cli", "unknown"],
        capture_output=True,
        text=True,
        check=False,
    )

    assert completed.returncode != 0
    payload = json.loads(completed.stderr.strip())
    assert payload["error"] == "unknown_command:unknown"


@pytest.mark.live
@pytest.mark.skipif(os.environ.get("NEWSROOM_LIVE_TESTS") != "1", reason="set NEWSROOM_LIVE_TESTS=1 to run the live trafilatura check")
def test_live_trafilatura_extracts_a_public_article():
    pytest.importorskip("trafilatura")
    article = extract_article("https://example.com/")

    assert article["main_content"]
    assert article["extractor"] == "trafilatura"


def test_download_html_rejects_non_http_urls():
    from newsroom_local_adapters.cli import _download_html

    with pytest.raises(RuntimeError, match="trafilatura_invalid_url"):
        _download_html("file:///etc/passwd")


def test_extract_article_rejects_private_and_single_label_urls():
    for url in ("http://127.0.0.1:1/nota", "http://10.0.0.7/nota", "http://approval-editor:3042/nota"):
        with pytest.raises(RuntimeError, match="trafilatura_blocked_url"):
            extract_article(url)


def _record_public_checks(monkeypatch):
    import newsroom_local_adapters.cli as cli
    from newsroom_media.url_guard import BlockedUrlError

    checked: list[str] = []

    def fake_assert(url, **_kwargs):
        checked.append(url)
        raise BlockedUrlError("url host is not public")

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def read(self):
            return b"<html><body>fixture</body></html>"

    class FakeOpener:
        def open(self, request, timeout):
            return FakeResponse()

    monkeypatch.setattr(cli, "assert_public_url", fake_assert)
    monkeypatch.setattr(cli, "build_guarded_opener", lambda **_kw: FakeOpener())
    return cli, checked


def test_download_html_skips_the_public_check_only_for_an_exact_allowlisted_host(monkeypatch):
    cli, checked = _record_public_checks(monkeypatch)
    monkeypatch.setenv("ARTICLE_EXTRACT_ALLOWED_HOSTS", " E2E-Fixtures. ")

    html = cli._download_html("http://e2e-fixtures:8000/aurenia-mediocampo.html")

    assert "fixture" in html
    assert checked == []


def test_download_html_keeps_the_public_check_without_an_allowlist(monkeypatch):
    from newsroom_media.url_guard import BlockedUrlError

    cli, checked = _record_public_checks(monkeypatch)
    monkeypatch.delenv("ARTICLE_EXTRACT_ALLOWED_HOSTS", raising=False)

    with pytest.raises(BlockedUrlError):
        cli._download_html("http://e2e-fixtures:8000/a.html")
    assert checked == ["http://e2e-fixtures:8000/a.html"]


def test_download_html_allowlist_never_matches_other_hosts_ips_or_userinfo(monkeypatch):
    from newsroom_media.url_guard import BlockedUrlError

    cli, checked = _record_public_checks(monkeypatch)
    monkeypatch.setenv("ARTICLE_EXTRACT_ALLOWED_HOSTS", "e2e-fixtures,169.254.169.254,127.0.0.1,*.example.com,")
    urls = [
        "http://sub.e2e-fixtures:8000/a.html",
        "http://e2e-fixtures.evil.com/a.html",
        "http://e2e-fixtures-2:8000/a.html",
        "http://e2e-fixtures@169.254.169.254/latest/meta-data/",
        "http://user:pass@e2e-fixtures:8000/a.html",
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8000/a.html",
        "http://news.example.com/a.html",
    ]
    for url in urls:
        with pytest.raises(BlockedUrlError):
            cli._download_html(url)
    assert checked == urls
