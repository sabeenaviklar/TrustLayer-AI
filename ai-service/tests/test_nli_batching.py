import asyncio
import threading
import time
from types import SimpleNamespace

import httpx
import pytest
import torch

import main as main_module
from config import settings
from pipeline.nli import NLIClassifier
from pipeline.vector_store import VectorStore
from schemas import CheckResultData, ClaimVerdict


class FakeBatch(dict):
    def to(self, device):
        return self


class FakeTokenizer:
    def __call__(
        self,
        premises,
        hypotheses,
        truncation=True,
        padding=True,
        max_length=512,
        return_tensors="pt",
    ):
        rows = []
        for premise, hypothesis in zip(premises, hypotheses):
            p_tokens = list(range(1, len(premise) % 7 + 2))
            h_tokens = list(range(1, len(hypothesis) % 7 + 2))
            rows.append(p_tokens + [0] + h_tokens)
        width = max(len(row) for row in rows)
        padded = torch.tensor([row + [0] * (width - len(row)) for row in rows])
        return FakeBatch(input_ids=padded)


class FakeModel:
    """Deterministic logits computed per row, independent of padding/batch shape."""

    def __init__(self):
        self.calls = 0
        self.active = 0
        self.max_active = 0
        self.delay = 0.0
        self._lock = threading.Lock()

    def __call__(self, input_ids):
        with self._lock:
            self.calls += 1
            self.active += 1
            self.max_active = max(self.max_active, self.active)
        try:
            if self.delay:
                time.sleep(self.delay)
            non_zero = (input_ids != 0).sum(dim=1).float()
            first_token = input_ids[:, 0].float()
            logits = torch.stack(
                [non_zero % 5, first_token, (non_zero + first_token) % 7], dim=1
            )
            return SimpleNamespace(logits=logits)
        finally:
            with self._lock:
                self.active -= 1


def make_classifier(max_concurrency=1):
    classifier = NLIClassifier(model_name="fake", cache_dir="/tmp", max_concurrency=max_concurrency)
    classifier.is_loaded = True
    classifier.device = "cpu"
    classifier.tokenizer = FakeTokenizer()
    classifier.model = FakeModel()
    return classifier


def test_mini_batching_matches_unbatched_results(monkeypatch):
    pairs = [
        (f"Premise sentence number {i} " * (i + 1), f"Claim number {i}")
        for i in range(5)
    ]
    classifier = make_classifier()

    monkeypatch.setattr(settings, "nli_batch_size", len(pairs))
    unbatched = classifier.predict_batch(pairs)
    assert classifier.model.calls == 1

    classifier.model.calls = 0
    monkeypatch.setattr(settings, "nli_batch_size", 2)
    batched = classifier.predict_batch(pairs)

    assert classifier.model.calls == 3  # 2 + 2 + 1
    assert batched == unbatched
    assert len(batched) == len(pairs)


def test_predict_batch_empty_and_invalid_batch_size():
    classifier = make_classifier()
    assert classifier.predict_batch([]) == []
    with pytest.raises(ValueError):
        classifier.predict_batch([("p", "h")], batch_size=0)


def test_max_concurrency_serializes_inference():
    classifier = make_classifier(max_concurrency=1)
    classifier.model.delay = 0.05

    threads = [
        threading.Thread(target=classifier.predict_batch, args=([("premise", "hyp")],))
        for _ in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert classifier.model.max_active == 1


@pytest.mark.asyncio
async def test_health_responds_while_slow_check_runs(monkeypatch):
    def slow_check(question, answer, workspace_id, regenerate=False):
        time.sleep(0.5)
        return CheckResultData(
            workspace_id=workspace_id,
            question=question,
            answer=answer,
            overall_verdict=ClaimVerdict.UNVERIFIABLE,
            reliability_score=40.0,
            total_claims=0,
            supported_count=0,
            contradicted_count=0,
            unverifiable_count=0,
            claims=[],
        )

    monkeypatch.setattr(main_module, "check_hallucinations", slow_check)

    transport = httpx.ASGITransport(app=main_module.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        check_task = asyncio.create_task(
            client.post(
                "/check",
                json={
                    "workspace_id": "ws_slow",
                    "question": "Is this slow?",
                    "answer": "The mocked check sleeps in a worker thread.",
                },
            )
        )
        await asyncio.sleep(0.05)

        started = time.perf_counter()
        health_response = await client.get("/health")
        health_elapsed = time.perf_counter() - started

        assert health_response.status_code == 200
        assert health_response.json()["success"] is True
        assert health_elapsed < 0.2
        assert not check_task.done()

        check_response = await check_task
        assert check_response.status_code == 200
        assert check_response.json()["success"] is True


@pytest.mark.asyncio
async def test_health_responds_while_slow_ingest_runs(monkeypatch):
    def slow_ingest(content_bytes, filename, workspace_id, doc_id):
        time.sleep(0.5)
        return 1, len(content_bytes)

    monkeypatch.setattr(main_module, "_ingest_document_sync", slow_ingest)

    transport = httpx.ASGITransport(app=main_module.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        ingest_task = asyncio.create_task(
            client.post(
                "/ingest",
                files={"file": ("slow.txt", b"TrustLayer reference content.", "text/plain")},
                data={"workspace_id": "ws_slow_ingest", "document_id": "doc_slow_1"},
            )
        )
        await asyncio.sleep(0.05)

        started = time.perf_counter()
        health_response = await client.get("/health")
        health_elapsed = time.perf_counter() - started

        assert health_response.status_code == 200
        assert health_response.json()["success"] is True
        assert health_elapsed < 0.2
        assert not ingest_task.done()

        ingest_response = await ingest_task
        assert ingest_response.status_code == 200
        assert ingest_response.json()["success"] is True


def test_concurrent_vector_store_add_and_query(tmp_path):
    store = VectorStore(persist_dir=str(tmp_path / "chroma_concurrent"))
    workspace_id = "ws_concurrent_safety"
    errors = []
    barrier = threading.Barrier(8)

    def writer(worker_idx: int):
        try:
            barrier.wait()
            for step in range(2):
                store.add_chunks(
                    workspace_id=workspace_id,
                    document_id=f"doc_{worker_idx}_{step}",
                    filename=f"file_{worker_idx}.txt",
                    chunks=[f"Worker {worker_idx} fact {step}: TrustLayer verifies claims."],
                )
        except Exception as exc:
            errors.append(exc)

    def reader():
        try:
            barrier.wait()
            for _ in range(4):
                store.query_similar(workspace_id, "TrustLayer verifies claims", top_k=3)
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=writer, args=(i,)) for i in range(4)]
    threads.extend(threading.Thread(target=reader) for _ in range(4))
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    assert store.count(workspace_id) == 8
    results = store.query_similar(workspace_id, "TrustLayer verifies claims", top_k=4)
    assert len(results) == 4
