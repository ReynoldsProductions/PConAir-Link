"""Ordering of cut requests (findings: cut desync 2026-12-07).

Every POST /cut arrives on its own connection and its own server thread, so two cuts sent back to back can be
handled in the opposite order. The controller numbers its cuts (`seq`, rising within one engine lifetime); the
engine applies a cut only if no newer one was applied before, so the last requested cut always wins.
"""


class CutOrder:
    """Not thread-safe on its own: the caller holds the cut lock."""

    def __init__(self) -> None:
        self.last_seq = 0

    def accept(self, seq) -> bool:
        """True when a cut carrying `seq` may be applied (and records it). Un-numbered cuts always apply."""
        if seq is None:
            return True
        if seq <= self.last_seq:
            return False
        self.last_seq = seq
        return True
