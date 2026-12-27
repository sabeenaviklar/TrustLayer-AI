#!/usr/bin/env python3
"""
Concurrency benchmark for the TrustLayer AI service.

Seeds a workspace with a reference document, fires N concurrent /check requests,
and polls /health at a fixed interval throughout. Reports /health latency
(min/mean/p95/max) and total /check throughput.

Usage:
    python scripts/bench_concurrency.py --base-url http://127.0.0.1:8001 \
        --requests 8 --health-interval 0.05 --json-out /tmp/bench.json
"""

import argparse
import asyncio
import json
import statistics
import time
from typing import Any, Dict, List

import httpx

SAMPLE_DOC = (
    "TrustLayer is an enterprise AI safety and compliance SaaS platform founded in 2024 "
    "and headquartered in San Francisco, California. "
    "TrustLayer offers two pricing plans: a Free plan with 100 checks per month and a "
    "Pro plan with 5,000 checks per month. "
    "The system uses cross-encoder NLI models to score whether AI answers are supported "
    "by source documents. "
    "Data is encrypted at rest using AES-256 and in transit using TLS 1.3. "
    "Customers must not share their API keys with unauthorized third parties."
)

CHECK_QUESTION = "Where is TrustLayer located and what plans are offered?"
CHECK_ANSWER = (
    "TrustLayer is headquartered in San Francisco, California. "
    "The platform offers a Free plan with 100 checks per month and a Pro plan with 5,000 checks per month."
)


async def seed_workspace(
    client: httpx.AsyncClient, workspace_id: str, document_id: str
) -> None:
    files = {
        "file": ("bench_overview.txt", SAMPLE_DOC.encode("utf-8"), "text/plain"),
    }
    data = {"workspace_id": workspace_id, "document_id": document_id}
    response = await client.post("/ingest", files=files, data=data)
    response.raise_for_status()
    payload = response.json()
    if not payload.get("success"):
        raise RuntimeError(f"Seeding failed: {payload}")


async def poll_health(
    base_url: str,
    interval: float,
    timeout: float,
    stop: asyncio.Event,
    latencies: List[float],
    failures: List[str],
) -> None:
    async with httpx.AsyncClient(base_url=base_url, timeout=timeout) as client:
        while not stop.is_set():
            started = time.perf_counter()
            try:
                response = await client.get("/health")
                elapsed = time.perf_counter() - started
                latencies.append(elapsed)
                if response.status_code != 200:
                    failures.append(f"HTTP {response.status_code}")
            except Exception as exc:  # noqa: BLE001 - benchmark reports every failure
                failures.append(type(exc).__name__)
            try:
                await asyncio.wait_for(stop.wait(), timeout=interval)
            except asyncio.TimeoutError:
                pass


async def run_benchmark(args: argparse.Namespace) -> Dict[str, Any]:
    workspace_id = args.workspace_id or f"bench_ws_{int(time.time() * 1000)}"
    document_id = f"bench_doc_{int(time.time() * 1000)}"
    check_payload = {
        "workspace_id": workspace_id,
        "question": CHECK_QUESTION,
        "answer": CHECK_ANSWER,
    }

    async with httpx.AsyncClient(base_url=args.base_url, timeout=args.timeout) as client:
        # Warm up so model/vector cache costs are not mixed into the measurement.
        await seed_workspace(client, workspace_id, document_id)
        warm = await client.post("/check", json=check_payload)
        warm.raise_for_status()

        health_latencies: List[float] = []
        health_failures: List[str] = []
        stop = asyncio.Event()
        health_task = asyncio.create_task(
            poll_health(
                args.base_url,
                args.health_interval,
                args.health_timeout,
                stop,
                health_latencies,
                health_failures,
            )
        )
        await asyncio.sleep(0.1)  # collect one idle /health sample

        async def one_check() -> Dict[str, Any]:
            started = time.perf_counter()
            try:
                response = await client.post("/check", json=check_payload)
                elapsed = time.perf_counter() - started
                return {
                    "status": response.status_code,
                    "elapsed": elapsed,
                    "success": bool(response.json().get("success")) if response.content else False,
                }
            except Exception as exc:  # noqa: BLE001 - benchmark reports every failure
                return {
                    "status": None,
                    "elapsed": time.perf_counter() - started,
                    "success": False,
                    "error": type(exc).__name__,
                }

        started = time.perf_counter()
        checks = await asyncio.gather(*(one_check() for _ in range(args.requests)))
        total_elapsed = time.perf_counter() - started

        stop.set()
        await health_task

    check_latencies = [c["elapsed"] for c in checks]
    health_sorted = sorted(health_latencies)

    def percentile(values: List[float], pct: float) -> float:
        if not values:
            return float("nan")
        idx = min(len(values) - 1, max(0, round((pct / 100) * (len(values) - 1))))
        return values[idx]

    return {
        "base_url": args.base_url,
        "requests": args.requests,
        "concurrency": args.requests,
        "check": {
            "successes": sum(1 for c in checks if c["status"] == 200 and c["success"]),
            "failures": sum(1 for c in checks if not (c["status"] == 200 and c["success"])),
            "throughput_rps": round(args.requests / total_elapsed, 3) if total_elapsed > 0 else 0.0,
            "total_elapsed_s": round(total_elapsed, 4),
            "latency_mean_s": round(statistics.mean(check_latencies), 4),
            "latency_max_s": round(max(check_latencies), 4),
        },
        "health": {
            "samples": len(health_latencies),
            "failures": len(health_failures),
            "latency_min_ms": round(min(health_latencies) * 1000, 3) if health_latencies else None,
            "latency_mean_ms": round(statistics.mean(health_latencies) * 1000, 3) if health_latencies else None,
            "latency_p95_ms": round(percentile(health_sorted, 95) * 1000, 3) if health_sorted else None,
            "latency_max_ms": round(max(health_latencies) * 1000, 3) if health_latencies else None,
        },
        "health_latencies_s": [round(x, 4) for x in health_latencies],
    }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Benchmark TrustLayer /check concurrency vs /health latency")
    parser.add_argument("--base-url", default="http://127.0.0.1:8001")
    parser.add_argument("--requests", type=int, default=8, help="number of concurrent /check requests")
    parser.add_argument("--workspace-id", help="optional fixed workspace ID (for pre-seeded environments)")
    parser.add_argument("--timeout", type=float, default=120.0, help="timeout for /ingest and /check requests")
    parser.add_argument("--health-interval", type=float, default=0.05, help="seconds between /health polls")
    parser.add_argument("--health-timeout", type=float, default=60.0, help="timeout for each /health poll")
    parser.add_argument("--json-out", help="optional path to save the JSON results")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    result = asyncio.run(run_benchmark(args))

    if args.json_out:
        with open(args.json_out, "w", encoding="utf-8") as fh:
            json.dump(result, fh, indent=2)

    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
