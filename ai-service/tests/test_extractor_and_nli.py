"""Unit tests for document text cleaning/extraction and NLI label resolution."""

import pytest

from pipeline.extractor import clean_text, extract_text_from_bytes


def test_clean_text_strips_non_printable_control_characters():
    raw = "Hello\x00world\x07!\x0bNext\x0cline\x1fend\x7f"
    assert clean_text(raw) == "Helloworld!Nextlineend"


def test_clean_text_normalizes_whitespace_and_newlines():
    raw = "  Alpha\xa0\tBeta\r\n\r\n\r\nGamma  "
    assert clean_text(raw) == "Alpha Beta\n\nGamma"


def test_clean_text_empty_input():
    assert clean_text("") == ""


def test_extract_text_from_txt_and_md_bytes():
    payload = "Line 1\x00\r\nLine   2\n\n\nLine 3".encode("utf-8")
    assert extract_text_from_bytes(payload, "notes.txt") == "Line 1\nLine 2\n\nLine 3"
    assert extract_text_from_bytes(payload, "README.md") == "Line 1\nLine 2\n\nLine 3"


def test_extract_text_invalid_pdf_raises_value_error():
    with pytest.raises(ValueError, match="Failed to parse PDF"):
        extract_text_from_bytes(b"not-a-pdf", "broken.pdf")
