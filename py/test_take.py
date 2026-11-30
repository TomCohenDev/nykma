"""Tests for py/take.py's choices, on made-up transcripts: no Whisper, no audio.

    .venv/Scripts/python -m unittest py/test_take.py
"""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parent / "blender")]
import take  # noqa: E402


def said(*utterances: tuple[float, str]) -> tuple[list[dict], list[dict]]:
    """Utterances from (start, text), a word every 0.3 s, and the words with their utterance index."""
    utts = []
    for start, text in utterances:
        ws = [{"text": t, "start": round(start + 0.3 * k, 2), "end": round(start + 0.3 * k + 0.25, 2), "p": 0.9} for k, t in enumerate(text.split())]
        utts.append({"start": start, "end": ws[-1]["end"], "words": ws})
    words = [{**w, "u": k} for k, u in enumerate(utts) for w in u["words"]]
    return utts, words


class Choose(unittest.TestCase):
    def test_last_complete_try_wins(self):
        _, words = said(
            (0.0, "you don't need to pay"),  # broken off
            (3.0, "you don't need to pay for leads tools"),  # complete
            (7.0, "you don't need to pay for leads tools."),  # complete, later: this one
            (11.0, "here's how to build one"),
        )
        lines = [{"id": "hook", "line": "You don't need to pay for leads tools."}, {"id": "how", "line": "Here's how to build one."}]
        picks = take.choose(lines, words)
        self.assertEqual(words[picks[0]["i"]]["start"], 7.0)
        self.assertEqual(words[picks[1]["i"]]["start"], 11.0)
        self.assertEqual(len(lines[0]["_tries"]), 3)
        self.assertFalse(lines[0]["_tries"][0]["complete"])

    def test_pick_overrides(self):
        _, words = said((0.0, "one two three four five"), (3.0, "one two three four five"))
        lines = [{"id": "a", "line": "one two three four five", "pick": 1}]
        self.assertEqual(take.choose(lines, words)[0]["i"], 0)

    def test_lines_keep_script_order(self):
        # The second line's only try comes before the first line's last try: the first line has to use its earlier one.
        _, words = said((0.0, "alpha beta gamma delta"), (2.0, "epsilon zeta eta theta"), (4.0, "alpha beta gamma delta"))
        lines = [{"id": "a", "line": "alpha beta gamma delta"}, {"id": "b", "line": "epsilon zeta eta theta"}]
        picks = take.choose(lines, words)
        self.assertLess(picks[0]["j"], picks[1]["i"])

    def test_misheard_last_word_still_ends_the_try(self):
        _, words = said((0.0, "אתם לא צריכים לשלם למערכות שימצאו לכם לידס."))
        lines = [{"id": "hook", "line": "אתם לא צריכים לשלם למערכות שימצאו לכם לידים."}]
        c = take.choose(lines, words)[0]
        self.assertEqual(c["j"], len(words) - 1)

    def test_unsaid_line_is_missing(self):
        _, words = said((0.0, "alpha beta gamma delta"))
        lines = [{"id": "a", "line": "alpha beta gamma delta"}, {"id": "b", "line": "nothing like this was said"}]
        self.assertIsNone(take.choose(lines, words)[1])


class Inside(unittest.TestCase):
    def test_restart_with_no_pause_loses_its_first_half(self):
        toks = [take.clean(t) for t in "ומחר בבוקר עשר ומחר בבוקר עשרה חדשים".split()]
        line = [take.clean(t) for t in "ומחר בבוקר עשרה חדשים".split()]
        self.assertEqual(take.restarts(toks, line), {0, 1, 2})

    def test_repeat_in_the_line_is_kept(self):
        toks = ["no", "no", "no", "not", "like", "that"]
        self.assertEqual(take.restarts(toks, ["no", "no", "no", "not", "like", "that"]), set())

    def test_pause_becomes_a_jump_cut(self):
        _, words = said((0.0, "one two"), (2.0, "three four"))
        e = np.full(400, -80.0)
        parts = take.parts_of(words, set(), words, 0, 0.5, e, -70)
        self.assertEqual(len(parts), 2)
        self.assertLessEqual(parts[0]["out"], words[2]["start"] - take.GUARD)

    def test_made_up_words_dont_clip_the_last_one(self):
        # Whisper's "thank you" with no length after the take's last word: the part runs past it, as if it weren't there.
        _, words = said((0.0, "find you"))
        words += [{"text": t, "start": 0.57, "end": 0.57, "p": 0.4, "u": 0} for t in ("thank", "you.")]
        e = np.full(400, -80.0)
        parts = take.parts_of(words[:2], set(), words, 0, 0.5, e, -70)
        self.assertGreaterEqual(parts[0]["out"], words[1]["end"] + take.POST)  # before: 0.54, inside "you" (to 0.55)

    def test_lines_said_back_to_back_meet_on_one_frame(self):
        # "one two" then "three four" 0.15 s later, as two lines: each part's padding runs into the other's.
        _, words = said((0.0, "one two"))
        _, nxt = said((0.70, "three four"))
        words += [{**w, "u": 1} for w in nxt]
        e = np.full(400, -30.0)
        e[56:72] = -60.0  # the quiet between them, and its quietest 4 frames from 0.58 s
        a = take.parts_of(words[:2], set(), words, 0, 0.5, e, -70)
        b = take.parts_of(words[2:], set(), words, 2, 0.5, e, -70)
        self.assertGreater(a[0]["out"], b[0]["in"])  # what the cutter did before: 0.1 s heard twice
        self.assertEqual(take.meet(a + b, e, 30), 1)
        self.assertEqual(a[0]["out"], b[0]["in"])
        self.assertAlmostEqual(a[0]["out"] * 30, round(a[0]["out"] * 30))  # on a frame
        self.assertTrue(0.55 <= a[0]["out"] <= 0.72)
        # Parts that don't overlap are left alone.
        c = [{"in": 0.0, "out": 1.0, "words": words[:1]}, {"in": 2.0, "out": 3.0, "words": words[2:3]}]
        self.assertEqual(take.meet(c, e, 30), 0)
        self.assertEqual((c[0]["out"], c[1]["in"]), (1.0, 2.0))


class Free(unittest.TestCase):
    def test_earlier_tries_and_count_in_go(self):
        utts, words = said(
            (0.0, "one two three"),
            (2.0, "I stopped making my slides in"),
            (5.0, "I stopped making my slides in Gamma or Canva."),
            (9.0, "Today I build them with code."),
        )
        lines, picks, left = take.free_cut(utts, words)
        self.assertEqual([ln["line"] for ln in lines], ["I stopped making my slides in Gamma or Canva.", "Today I build them with code."])
        self.assertIn("count-in", left[0])
        self.assertIn("earlier try", left[3])


class Screen(unittest.TestCase):
    def test_lined_up_by_its_sound_or_not_at_all(self):
        import json, tempfile, wave
        rng = np.random.default_rng(3)
        # Two minutes of "speech": bursts of noise with pauses between them.
        cam = np.concatenate([rng.normal(0, 0.3 if k % 3 else 0.002, int(take.SR * rng.uniform(0.2, 0.9))) for k in range(240)]).astype(np.float32)
        start = 37.5
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "meta.json").write_text(json.dumps({"name": "screen", "sound": "x"}))
            self.assertIsNone(take.sync_screen(cam, d)["at"])  # no audio.wav: no sound
            pcm = (cam[int(start * take.SR): int((start + 40) * take.SR)] * 20000).astype(np.int16)
            with wave.open(str(d / "audio.wav"), "wb") as w:
                w.setnchannels(1), w.setsampwidth(2), w.setframerate(take.SR), w.writeframes(pcm.tobytes())
            self.assertAlmostEqual(take.sync_screen(cam, d)["at"], start, delta=0.02)


class RoomTone(unittest.TestCase):
    """The room tone laid under the cuts: the longest clean gap between words, never one with a click in it."""

    def pick(self, e, words, floor=-60.0):
        cut = []
        ffmpeg, public = take.ffmpeg, take.public
        take.ffmpeg = lambda *args: cut.append(args) or ""
        take.public = lambda p: str(p)
        try:
            return take.room_tone(e, words, floor, Path("voice.wav"), Path("tone.wav"), len(e) / 100), cut
        finally:
            take.ffmpeg, take.public = ffmpeg, public

    def test_longest_clean_gap(self):
        e = np.full(2000, -60.0)  # 20 s of room at -60 dB, 10 ms a value
        words = [{"start": 0.0, "end": 2.0}, {"start": 3.0, "end": 6.0}, {"start": 9.0, "end": 20.0}]  # gaps 2-3 s and 6-9 s
        e[750] = -20.0  # a click in the long gap, at 7.5 s
        tone, cut = self.pick(e, words)
        # The long gap has the click in every 3 s window, so the clean stretches are 6.15-7.49 or 7.51-8.85 (1.3 s), longer than 2.15-2.85.
        self.assertIsNotNone(tone)
        self.assertGreater(tone["seconds"], 1.0)
        self.assertTrue(tone["from"] + tone["seconds"] <= 7.5 or tone["from"] >= 7.5)
        self.assertEqual(len(cut), 1)

    def test_none_without_a_gap_or_with_gated_pauses(self):
        e = np.full(1000, -60.0)
        self.assertIsNone(self.pick(e, [{"start": 0.0, "end": 5.0}, {"start": 5.3, "end": 10.0}])[0])  # no gap of 0.4 s once edges are kept clear
        self.assertIsNone(self.pick(np.full(1000, -120.0), [{"start": 0.0, "end": 2.0}, {"start": 5.0, "end": 10.0}], floor=-120.0)[0])


class Spelling(unittest.TestCase):
    def test_lexicon_and_prefix(self):
        words = [{"text": "ב", "start": 0, "end": 0.1}, {"text": "-css,", "start": 0.1, "end": 0.4}, {"text": "קלוד,", "start": 0.5, "end": 0.8}]
        out = take.spell(words, {"css": "CSS", "קלוד": "Claude"})
        self.assertEqual([w["text"] for w in out], ["ב־CSS,", "Claude,"])


if __name__ == "__main__":
    unittest.main()
