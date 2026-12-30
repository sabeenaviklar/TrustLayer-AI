import pytest
from pipeline.chunker import chunk_document, split_into_claims, split_sentences


def test_sentence_starting_with_number_keeps_digits():
    assert split_sentences("2023 revenue grew 5%.") == ["2023 revenue grew 5%."]


def test_list_markers_are_removed():
    text = "- First point here.\n2. Second point here.\n3) Third point here.\n• Fourth point here."
    assert split_sentences(text) == [
        "First point here.", "Second point here.", "Third point here.", "Fourth point here."
    ]


def test_decimal_at_line_start_is_not_a_list_marker():
    assert split_sentences("2.5 million units were sold.") == ["2.5 million units were sold."]


def test_abbreviations_keep_casing_and_do_not_split():
    result = split_sentences("Contact Dr. Smith at Acme Inc. today. Refunds take 30 days.")
    assert result == ["Contact Dr. Smith at Acme Inc. today.", "Refunds take 30 days."]


def test_abbreviation_inside_word_does_not_block_split():
    assert split_sentences("Visit Tesco. Prices dropped.") == ["Visit Tesco.", "Prices dropped."]


@pytest.mark.parametrize("text", ["", "   \n\n  "])
def test_chunk_document_blank_input(text):
    assert chunk_document(text) == []


def test_chunk_document_short_text_is_single_chunk():
    assert chunk_document("A short document.") == ["A short document."]


@pytest.mark.parametrize("text", [
    "word " * 400,
    "A" * 1200,
    ("Sentence number one is here. " * 60 + "\n\n") * 3,
])
def test_chunks_never_exceed_chunk_size(text):
    chunks = chunk_document(text, chunk_size=500, chunk_overlap=100)
    assert len(chunks) > 1
    assert all(0 < len(c) <= 500 for c in chunks)


def test_unpunctuated_text_is_fully_covered():
    chunks = chunk_document("A" * 1200, chunk_size=500, chunk_overlap=100)
    assert chunks[0] == "A" * 500
    assert sum(len(c) for c in chunks) >= 1200


def test_consecutive_chunks_overlap():
    text = " ".join(f"Sentence {i} talks about topic {i}." for i in range(60))
    chunks = chunk_document(text, chunk_size=300, chunk_overlap=60)
    assert all(nxt.startswith(prev[-60:]) for prev, nxt in zip(chunks, chunks[1:]))


def test_invalid_overlap_raises():
    with pytest.raises(ValueError):
        chunk_document("text", chunk_size=100, chunk_overlap=100)


def test_issue_40_short_region_codes_preserved_in_long_document():
    short = "Available regions:\nUS\nUK\nEU"
    long = short + "\n" + "Delivery information is available on request. " * 20

    short_chunks = chunk_document(short, 80, 10)
    long_chunks = chunk_document(long, 80, 10)

    for region in ["US", "UK", "EU"]:
        assert region in " ".join(short_chunks).split()
        assert region in " ".join(long_chunks).split()


@pytest.mark.parametrize("fragment", ["A", "OK", "USD"])
def test_one_two_and_three_character_fragments_are_preserved(fragment):
    text = f"Symbols:\n{fragment}\n" + "Delivery information is available on request. " * 8
    chunks = chunk_document(text, chunk_size=60, chunk_overlap=10)
    assert fragment in " ".join(chunks).split()


@pytest.mark.parametrize("fragment", ["7", "42", "0.5"])
def test_short_numeric_values_are_preserved(fragment):
    text = f"Values:\n{fragment}\n" + "Delivery information is available on request. " * 8
    chunks = chunk_document(text, chunk_size=60, chunk_overlap=10)
    assert fragment in " ".join(chunks).split()


def test_mixed_short_and_long_sentences_in_oversized_paragraph():
    lines = [
        "This opening sentence gives enough context to be retained.",
        "US",
        "Another complete sentence continues the explanation in detail.",
        "UK",
        "The closing sentence wraps up this section clearly.",
        "EU",
    ]
    text = "\n".join(lines * 4)
    chunks = chunk_document(text, chunk_size=120, chunk_overlap=20)
    tokens = " ".join(chunks).split()
    assert {"US", "UK", "EU"} <= set(tokens)
    assert "This opening sentence" in " ".join(chunks)


def test_oversized_paragraph_containing_only_short_fragments():
    fragments = ["US", "UK", "EU", "7", "OK", "A"]
    text = "\n".join(fragments * 20)
    chunks = chunk_document(text, chunk_size=30, chunk_overlap=5)
    assert len(chunks) > 1
    assert all(0 < len(c) <= 30 for c in chunks)
    assert set(fragments) <= set(" ".join(chunks).split())


def test_short_fragments_at_beginning_middle_and_end_are_preserved():
    filler = "A normal sentence with several words provides context. " * 3
    text = "US\n" + filler + "\nUK\n" + filler + "\nEU"
    chunks = chunk_document(text, chunk_size=80, chunk_overlap=10)
    tokens = " ".join(chunks).split()
    assert {"US", "UK", "EU"} <= set(tokens)


def test_short_fragments_preserved_across_multiple_oversized_paragraphs():
    first = "Region list:\nUS\nUK\n" + "Delivery information is available on request. " * 4
    second = "More regions:\nEU\nOK\n" + "Delivery information is available on request. " * 4
    chunks = chunk_document(first + "\n\n" + second, chunk_size=80, chunk_overlap=10)
    assert {"US", "UK", "EU", "OK"} <= set(" ".join(chunks).split())


@pytest.mark.parametrize("fragment", ["é", "日本", "€"])
def test_short_unicode_fragments_are_preserved(fragment):
    text = f"Available:\n{fragment}\n" + "Delivery information is available on request. " * 8
    chunks = chunk_document(text, chunk_size=60, chunk_overlap=10)
    assert fragment in " ".join(chunks).split()


def test_chunk_document_keeps_abbreviations_intact():
    text = "Contact Dr. Smith at Acme Inc. today.\n" * 12
    chunks = chunk_document(text, chunk_size=50, chunk_overlap=0)
    assert chunks
    assert all("Dr. Smith" in c and "Acme Inc." in c for c in chunks)
    assert "\ue000" not in "".join(chunks)


def test_chunk_document_preserves_short_list_items_without_markers():
    text = "- US\n2. UK\n3) EU\n" + "- Delivery information is available on request.\n" * 8
    chunks = chunk_document(text, chunk_size=60, chunk_overlap=0)
    assert {"US", "UK", "EU"} <= set(" ".join(chunks).split())
    assert "- US" not in "\n".join(chunks)


def test_zero_overlap_preserves_short_fragments():
    text = "US\nUK\n" + "Delivery information is available on request. " * 8
    chunks = chunk_document(text, chunk_size=80, chunk_overlap=0)
    assert chunks
    assert all(0 < len(c) <= 80 for c in chunks)
    assert {"US", "UK"} <= set(" ".join(chunks).split())


@pytest.mark.parametrize("chunk_size,chunk_overlap", [(20, 0), (40, 10), (80, 10), (200, 50)])
def test_short_fragments_respect_chunk_size_and_overlap(chunk_size, chunk_overlap):
    fragments = ["US", "UK", "EU", "7", "日本"]
    text = "\n".join(fragments) + "\n" + "Delivery information is available on request. " * 12
    chunks = chunk_document(text, chunk_size, chunk_overlap)
    assert chunks
    assert all(0 < len(c) <= chunk_size for c in chunks)
    assert set(fragments) <= set(" ".join(chunks).split())


def test_split_sentences_default_still_filters_short_fragments():
    assert split_sentences("US\nUK\nEU") == []
    assert split_sentences("Complete sentence here.\nUS\nOK") == ["Complete sentence here."]


@pytest.mark.parametrize("text", ["", "   \n\n  "])
def test_split_sentences_blank_input(text):
    assert split_sentences(text) == []


def test_split_into_claims_preserves_filtering_and_fallback():
    assert split_into_claims("") == []
    assert split_into_claims("   ") == []
    assert split_into_claims("Complete claim here.\nUS") == ["Complete claim here."]
    assert split_into_claims("US UK EU") == ["US UK EU"]
    assert split_into_claims("US") == ["US"]
    assert split_into_claims("US\nUK\nEU") == ["US\nUK\nEU"]
