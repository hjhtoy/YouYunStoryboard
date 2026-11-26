import assert from 'node:assert/strict';
import test from 'node:test';
import { parseShot } from '../src/projects.mjs';

const image = 'A10_长衫主顾_四视图.png';
const audio = '室内 人声.wav';
const video = '参考视频.mov';

test('uses filename duration and binds repeated placeholders by media type and number', () => {
  const source = `<Subject 1>\n${image} as <Picture 2>，${image} <Picture 2>\n${audio}，见 <Audio 2>\n${video} 见 <Video 2>\n再次使用 <Picture 2>。`;
  const shot = parseShot('S01_示例_12s.txt', source, [image, audio, video]);
  assert.deepEqual(shot.issues, []);
  assert.equal(shot.seconds, 12);
  assert.deepEqual(shot.refs.map(ref => ref.name), [image, audio, video]);
  assert.deepEqual(shot.parts.filter(part => part.ref).map(part => part.ref.name), [image, image, audio, video, image]);
  const output = shot.parts.map(part => part.text ?? `@${part.ref.kind}`).join('');
  assert.equal(output, 'Subject 1\n@picture，@picture\n@audio\n@video\n再次使用 @picture。');
});

test('reports missing assets, ambiguous bindings, and unknown placeholders', () => {
  const shot = parseShot('片段_31s.txt',
    `${image} <Picture 1>\n缺少的图.png as <Picture 1>\n<Picture 3>`, [image]);
  assert.match(shot.issues.join(), /4–30/);
  assert.match(shot.issues.join(), /assets 缺少 缺少的图[.]png/);
  assert.match(shot.issues.join(), /Picture 1.*对应多个文件/);
  assert.match(shot.issues.join(), /找不到 <Picture 3>/);
});

test('removes the full asset declaration and preserves the rest of the prompt', () => {
  const source = `<Subject 1> is seated. Use ${image} as <Picture 2>.\n<d>[Chinese] 你好。</d> See <Subject 1>.`;
  const shot = parseShot('S02_示例_12s.txt', source, [image]);
  const output = shot.parts.map(part => part.text ?? '@图片1').join('');
  assert.equal(output, 'Subject 1 is seated. Use @图片1.\n<d>[Chinese] 你好。</d> See Subject 1.');
});

test('removes optional backslash escapes on library placeholders', () => {
  const source = '参考 ' + image + '，见 \\<Picture 2>\\' + '\n下一行。';
  const shot = parseShot('S03_示例_12s.txt', source, [image]);
  assert.deepEqual(shot.issues, []);
  assert.equal(shot.parts.map(part => part.text ?? '@图片1').join(''), '参考 @图片1\n下一行。');
});
