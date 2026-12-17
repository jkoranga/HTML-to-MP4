const words = (text) => text.trim().split(/\s+/u).filter(Boolean);
const normalize = (word) => word
  .normalize('NFKD')
  .toLowerCase()
  .replace(/[०-९]/gu, (digit) => String(digit.codePointAt(0) - 0x966))
  .replace(/[^\p{L}\p{M}\p{N}]|\u093c/gu, '');

// Hindi speech can be transcribed in Urdu script. Compare consonants in that case,
// since Urdu usually omits short vowels and writes several sounds differently.
const consonants = [
  ['कखقکكخ', 'k'], ['गघگغ', 'g'], ['चछچ', 'c'], ['जझجژزظ', 'j'],
  ['टतठथٹتطث', 't'], ['डदढधڈدذض', 'd'], ['नणञङن', 'n'], ['पپ', 'p'],
  ['बभب', 'b'], ['फف', 'f'], ['मم', 'm'], ['यیيئ', 'y'],
  ['रऱرڑ', 'r'], ['लळل', 'l'], ['वؤ', 'v'], ['शषش', 'x'],
  ['सسص', 's'], ['हہهحع', 'h']
];
const consonantMap = new Map(consonants.flatMap(([letters, sound]) =>
  Array.from(letters, (letter) => [letter, sound])));

function phoneticKey(word) {
  return Array.from(word, (letter) => consonantMap.get(letter) ?? '')
    .join('').replace(/(.)\1+/gu, '$1');
}

export function matchCaptions(scenes, chunks, duration) {
  const script = scenes.flatMap(({ text }) => words(text));
  const expected = script.map(normalize);
  const expectedSounds = expected.map(phoneticKey);
  const heard = chunks.flatMap(({ text, timestamp }) => {
    if (!timestamp || !Number.isFinite(timestamp[0]) || typeof text !== 'string') return [];
    const tokens = words(text).map(normalize).filter(Boolean);
    const begin = Math.min(duration, Math.max(0, timestamp[0]));
    const end = Math.max(begin, Math.min(duration, timestamp[1] ?? begin));
    return tokens.map((word, index) => ({
      word, time: begin + (end - begin) * index / tokens.length,
      sounds: /\p{Script=Arabic}/u.test(word)
        ? [phoneticKey(word), phoneticKey(word.replace(/[ہه]$/u, ''))]
        : []
    }));
  });
  if (!expected.length || !heard.length || expected.length * heard.length > 16_000_000) return null;
  const matches = (i, j) => expected[i] && (expected[i] === heard[j].word ||
    (expectedSounds[i].length >= 2 && heard[j].sounds.includes(expectedSounds[i])));

  // Prefer the longest ordered match so repeated words retain their places in the script.
  const stride = heard.length + 1;
  const lengths = new Uint16Array((expected.length + 1) * stride);
  for (let i = expected.length - 1; i >= 0; i--) {
    for (let j = heard.length - 1; j >= 0; j--) {
      const index = i * stride + j;
      lengths[index] = matches(i, j)
        ? 1 + lengths[index + stride + 1]
        : Math.max(lengths[index + stride], lengths[index + 1]);
    }
  }
  if (lengths[0] < Math.ceil(expected.length * 0.5)) return null;

  const anchors = [];
  let i = 0;
  let j = 0;
  while (i < expected.length && j < heard.length) {
    if (matches(i, j)) {
      anchors.push({ index: i++, time: heard[j++].time });
    } else if (lengths[(i + 1) * stride + j] >= lengths[i * stride + j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  let offset = 0;
  for (const scene of scenes) {
    const length = words(scene.text).length;
    if (length && !anchors.some(({ index }) => index >= offset && index < offset + length)) return null;
    offset += length;
  }

  const first = anchors[0];
  const last = anchors.at(-1);
  const typical = last.index > first.index
    ? Math.max(0.12, Math.min(0.45, (last.time - first.time) / (last.index - first.index)))
    : 0.25;
  anchors.unshift({ index: -1, time: Math.max(0, first.time - typical * (first.index + 1)) });
  anchors.push({ index: expected.length, time: Math.min(duration, last.time + typical * (expected.length - last.index)) });

  const timings = [];
  let right = 1;
  for (let index = 0; index < expected.length; index++) {
    while (anchors[right].index < index) right++;
    const before = anchors[right - 1];
    const after = anchors[right];
    const ratio = (index - before.index) / (after.index - before.index);
    timings.push(Math.max(timings.at(-1) ?? 0, before.time + ratio * (after.time - before.time)));
  }
  offset = 0;
  return scenes.map(({ text }) => {
    const length = words(text).length;
    const times = timings.slice(offset, offset + length);
    offset += length;
    return times;
  });
}

export function estimateCaptions(scenes, pauses, duration) {
  return scenes.map(({ text, startTime, endTime }) => {
    const begin = Math.max(0, startTime);
    const end = Math.min(duration, endTime);
    const count = words(text).length;
    if (!count || end <= begin) return [];
    const active = [];
    let cursor = begin;
    for (const pause of pauses) {
      const start = Math.max(cursor, pause.start);
      const finish = Math.min(end, pause.end);
      if (finish <= start) continue;
      if (start > cursor) active.push([cursor, start]);
      cursor = finish;
    }
    if (cursor < end) active.push([cursor, end]);
    if (!active.length) return [];
    const speech = active.reduce((sum, [a, b]) => sum + b - a, 0);
    return Array.from({ length: count }, (_, index) => {
      let elapsed = speech * index / count;
      for (const [start, finish] of active) {
        if (elapsed < finish - start - 1e-9) return start + elapsed;
        elapsed = Math.max(0, elapsed - (finish - start));
      }
      return end;
    });
  });
}

function srtTime(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000);
  const clock = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return clock.map((value) => String(value).padStart(2, '0')).join(':') +
    ',' + String(milliseconds % 1000).padStart(3, '0');
}

function buildSrt(groups, duration) {
  const entries = [];
  let previousEnd = 0;
  for (const group of groups) {
    let line = [];
    function addCue(nextStart = duration) {
      if (!line.length) return;
      const start = Math.max(previousEnd, Math.round(line[0].start * 1000));
      const end = Math.round(Math.min(duration, nextStart, line.at(-1).end) * 1000);
      if (end > start) {
        const text = line.map((word) => word.text).join(' ').replaceAll('-->', '→');
        entries.push([entries.length + 1, srtTime(start) + ' --> ' + srtTime(end), text].join('\n'));
        previousEnd = end;
      }
      line = [];
    }
    for (const word of group) {
      const previous = line.at(-1);
      if (previous && (line.length >= 8 || word.start - line[0].start >= 4.5 ||
          word.start - previous.end > 0.7 || /[.!?।！？]$/u.test(previous.text))) {
        addCue(word.start);
      }
      line.push(word);
    }
    addCue();
  }
  return entries.length ? entries.join('\n\n') + '\n' : '';
}

export function scriptSrt(scenes, times, duration, speechMatched) {
  const groups = scenes.map(({ text, endTime }, index) => {
    const starts = times[index] ?? [];
    const nextSceneStart = times.slice(index + 1).find((scene) => scene.length)?.[0] ?? duration;
    const endOfScene = speechMatched ? nextSceneStart : Math.min(nextSceneStart, endTime);
    return words(text).flatMap((word, position) => {
      const start = starts[position];
      if (!Number.isFinite(start) || start >= duration) return [];
      const end = Math.min(starts[position + 1] ?? endOfScene, start + 0.85);
      return [{ text: word, start, end }];
    });
  });
  return buildSrt(groups, duration);
}

export function transcriptSrt(chunks, duration) {
  const timedWords = chunks.flatMap(({ text, timestamp }) => {
    if (typeof text !== 'string' || !Number.isFinite(timestamp?.[0]) || timestamp[0] >= duration) return [];
    const start = Math.max(0, timestamp[0]);
    const end = Math.min(duration, timestamp[1] > start ? timestamp[1] : start + 0.45);
    return [{ text: words(text).join(' '), start, end }].filter((word) => word.text);
  });
  return buildSrt([timedWords], duration);
}
