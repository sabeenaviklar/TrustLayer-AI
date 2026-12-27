import os
import logging
import threading
from typing import List, Dict, Tuple, Optional
import torch
from transformers import AutoTokenizer, AutoModelForSequenceClassification
from config import settings

logger = logging.getLogger("trustlayer.nli")

class NLIClassifier:
    def __init__(
        self,
        model_name: Optional[str] = None,
        cache_dir: Optional[str] = None,
        max_concurrency: Optional[int] = None,
    ):
        self.model_name = model_name or settings.nli_model
        self.cache_dir = cache_dir or settings.hf_home
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.tokenizer = None
        self.model = None
        self.label_map = {"entailment": 1, "contradiction": 0, "neutral": 2}
        self.is_loaded = False
        self._load_lock = threading.Lock()
        self.max_concurrency = max_concurrency or settings.nli_max_concurrency
        # Thread-safe cap: endpoints invoke inference from worker threads, and
        # concurrent forward passes multiply peak memory/tensor usage.
        self._inference_slots = threading.BoundedSemaphore(self.max_concurrency)

    def load(self):
        """Loads tokenizer and model weights into memory."""
        if self.is_loaded:
            return

        with self._load_lock:
            if self.is_loaded:
                return

            logger.info(f"Loading NLI model '{self.model_name}' on device '{self.device}'...")
            tokenizer = AutoTokenizer.from_pretrained(
                self.model_name,
                cache_dir=self.cache_dir
            )
            model = AutoModelForSequenceClassification.from_pretrained(
                self.model_name,
                cache_dir=self.cache_dir
            )
            model.to(self.device)
            model.eval()

            label_map = dict(self.label_map)
            # Dynamically resolve label indices from model.config.id2label
            if hasattr(model.config, "id2label") and model.config.id2label:
                logger.info(f"Found model id2label mapping: {model.config.id2label}")
                resolved = {}
                for idx, label_name in model.config.id2label.items():
                    lbl = str(label_name).lower()
                    int_idx = int(idx)
                    if "entail" in lbl:
                        resolved["entailment"] = int_idx
                    elif "contra" in lbl:
                        resolved["contradiction"] = int_idx
                    elif "neut" in lbl:
                        resolved["neutral"] = int_idx
                if len(resolved) == 3:
                    label_map = resolved
                    logger.info(f"Dynamically mapped NLI labels: {label_map}")

            self.tokenizer = tokenizer
            self.model = model
            self.label_map = label_map
            self.is_loaded = True
            logger.info(f"NLI model '{self.model_name}' loaded successfully.")

    @torch.inference_mode()
    def predict_pair(self, premise: str, hypothesis: str) -> Dict[str, float]:
        """
        Runs NLI inference on a single (premise, hypothesis) pair.
        Premise: The reference evidence chunk or sentence from documents.
        Hypothesis: The AI claim to be verified.
        """
        if not self.is_loaded:
            self.load()

        with self._inference_slots:
            inputs = self.tokenizer(
                premise,
                hypothesis,
                truncation=True,
                max_length=512,
                return_tensors="pt"
            ).to(self.device)

            outputs = self.model(**inputs)
            probs = torch.softmax(outputs.logits[0], dim=-1).cpu().tolist()

        entailment = float(probs[self.label_map["entailment"]])
        contradiction = float(probs[self.label_map["contradiction"]])
        neutral = float(probs[self.label_map["neutral"]])

        return {
            "entailment": round(entailment, 4),
            "contradiction": round(contradiction, 4),
            "neutral": round(neutral, 4)
        }

    @torch.inference_mode()
    def predict_batch(
        self,
        pairs: List[Tuple[str, str]],
        batch_size: Optional[int] = None,
    ) -> List[Dict[str, float]]:
        """
        Runs batch NLI inference on multiple (premise, hypothesis) pairs,
        bounded to small mini-batches to cap padded-tensor memory use.
        """
        if not pairs:
            return []
        if not self.is_loaded:
            self.load()

        resolved_batch_size = (
            settings.nli_batch_size if batch_size is None else batch_size
        )
        if resolved_batch_size < 1:
            raise ValueError("batch_size must be at least 1")

        results: List[Dict[str, float]] = []
        with self._inference_slots:
            for start in range(0, len(pairs), resolved_batch_size):
                batch = pairs[start:start + resolved_batch_size]
                premises = [p for p, _ in batch]
                hypotheses = [h for _, h in batch]

                inputs = self.tokenizer(
                    premises,
                    hypotheses,
                    truncation=True,
                    padding=True,
                    max_length=512,
                    return_tensors="pt"
                ).to(self.device)

                outputs = self.model(**inputs)
                probs = torch.softmax(outputs.logits, dim=-1).cpu().tolist()

                for p in probs:
                    results.append({
                        "entailment": round(float(p[self.label_map["entailment"]]), 4),
                        "contradiction": round(float(p[self.label_map["contradiction"]]), 4),
                        "neutral": round(float(p[self.label_map["neutral"]]), 4)
                    })

        return results

# Global singleton
nli_model = NLIClassifier()
