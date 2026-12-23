"""Open-weights d1 behind OpenRouter's Decisions API v1.

POST /api/v1/decisions takes the v1 request ({model, state, questions}, images
as image_url data-URL parts in a state array) and returns the v1 response
({answers, usage}), so the client that calls OpenRouter calls this too: point
CAPTAIN_MODEL_URL here and set CAPTAIN_MODEL to the open model's id. Runs on the
Mac host (mps, bf16).

Limits:
  - one model per process (D1_MODEL); the request's model field is not used
  - one forward pass at a time (a lock); concurrent calls queue
  - no authentication: bind it to loopback or a trusted network
  - a v1 `box` is d1's best box; the v1 `assets` map is not supported
"""
import base64
import io
import os
import threading
import time
from typing import Any, Dict, List, Optional

import torch
from fastapi import FastAPI
from PIL import Image
from pydantic import BaseModel

MODEL_ID = os.environ.get('D1_MODEL', 'LiquidAI/d1-2B')
DEVICE = 'cuda' if torch.cuda.is_available() else 'mps' if torch.backends.mps.is_available() else 'cpu'
DTYPE = torch.float32 if DEVICE == 'cpu' else torch.bfloat16

app = FastAPI(title='captain d1 server')
model = None
lock = threading.Lock()


def load():
    global model
    if model is None:
        from transformers import AutoModel

        model = AutoModel.from_pretrained(MODEL_ID, trust_remote_code=True, dtype=DTYPE).to(DEVICE)
        model.eval()
    return model


class DecisionsRequest(BaseModel):
    model: Optional[str] = None
    state: Any = ''
    questions: Dict[str, Dict[str, Any]]


def decode(data_url: str) -> Image.Image:
    # data:image/png;base64,....
    payload = data_url.split(',', 1)[1] if data_url.startswith('data:') else data_url
    return Image.open(io.BytesIO(base64.b64decode(payload))).convert('RGB')


def split_state(state: Any):
    """A v1 state array holds image_url parts and plain strings; d1 takes the
    images as media and the rest as its state."""
    if not isinstance(state, list):
        return state, []
    images, rest = [], []
    for item in state:
        if isinstance(item, dict) and item.get('type') == 'image_url':
            images.append(decode(item['image_url']['url']))
        else:
            rest.append(item)
    return ('\n'.join(map(str, rest)) if rest else None), images


def to_d1(question: Dict[str, Any]) -> Dict[str, Any]:
    if question.get('type') == 'box':
        return {'type': 'boxes', 'instructions': question.get('instructions', ''), 'max': 4}
    return question


def to_v1(question: Dict[str, Any], answer: Dict[str, Any]) -> Dict[str, Any]:
    if question.get('type') != 'box':
        return answer
    found = (answer or {}).get('boxes') or []
    if not found:
        return {'type': 'refusal'}
    best = max(found, key=lambda b: b.get('found', 0))
    return {'type': 'box', 'box': best['box'], 'confidence': best.get('confidence', best.get('found', 0))}


@app.get('/health')
def health():
    return {'model': MODEL_ID, 'device': DEVICE, 'dtype': str(DTYPE), 'loaded': model is not None}


@app.get('/api/v1/models')
def models():
    return {'data': [{'id': MODEL_ID}]}


@app.post('/api/v1/decisions')
def decisions(req: DecisionsRequest):
    state, images = split_state(req.state)
    questions = {k: to_d1(q) for k, q in req.questions.items()}
    with lock:
        m = load()
        started = time.time()
        with torch.inference_mode():
            out = m.system_one(state, questions, media=images or None)
    answers = {k: to_v1(req.questions[k], a) for k, a in out['answers'].items()}
    usage = dict(out.get('usage') or {})
    usage.setdefault('output_tokens', 0)
    usage['cost'] = 0
    usage['latency_ms'] = int((time.time() - started) * 1000)
    return {'model': MODEL_ID, 'answers': answers, 'usage': usage}
