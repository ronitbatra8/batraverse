from functools import lru_cache

from .config import MODEL_NAME


@lru_cache(maxsize=1)
def get_model():
    from sentence_transformers import SentenceTransformer

    return SentenceTransformer(MODEL_NAME)


def embed_texts(texts: list[str]) -> list[list[float]]:
    if not texts:
        return []
    model = get_model()
    vecs = model.encode(
        texts,
        normalize_embeddings=True,
        batch_size=64,
        show_progress_bar=False,
    )
    return vecs.tolist()


@lru_cache(maxsize=512)
def embed_one(text: str) -> list[float]:
    """Cache single-query/term embeddings; searches repeat the same words often."""
    return embed_texts([text])[0]