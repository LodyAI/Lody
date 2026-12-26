// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  partitionReadableFiles,
  readDroppedTransfer,
  selectPastedClipboardFiles,
  splitImageAndFileAttachments,
} from '../src/lib/file-drop';

type FakeItem = {
  kind: string;
  getAsFile: () => File | null;
  webkitGetAsEntry?: () => { isDirectory: boolean } | null;
};

function fileItem(file: File, entry?: { isDirectory: boolean } | null): FakeItem {
  return {
    kind: 'file',
    getAsFile: () => file,
    ...(entry === undefined ? {} : { webkitGetAsEntry: () => entry }),
  };
}

describe('splitImageAndFileAttachments', () => {
  it('routes picker selections by supported image MIME type rather than filename', () => {
    const imageWithTextExtension = new File(['image'], 'preview.txt', { type: 'image/png' });
    const fileWithImageExtension = new File(['document'], 'report.png', {
      type: 'application/pdf',
    });
    const fileWithoutMime = new File(['data'], 'archive.bin');

    expect(
      splitImageAndFileAttachments([
        imageWithTextExtension,
        fileWithImageExtension,
        fileWithoutMime,
      ])
    ).toEqual({
      images: [imageWithTextExtension],
      attachments: [fileWithImageExtension, fileWithoutMime],
    });
  });

  it('routes SVG images to general file attachments', () => {
    const svg = new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], 'diagram.svg', {
      type: 'image/svg+xml',
    });

    expect(splitImageAndFileAttachments([svg])).toEqual({
      images: [],
      attachments: [svg],
    });
  });
});

describe('readDroppedTransfer', () => {
  it('keeps a dropped folder out of the attachment list', () => {
    // A folder arrives as a File with no type and the folder's name, exactly
    // like a typeless file; only the entry API tells them apart.
    const folder = new File([], 'src');
    const typelessFile = new File(['data'], 'Makefile');
    const image = new File(['png'], 'shot.png', { type: 'image/png' });

    expect(
      readDroppedTransfer({
        items: [
          fileItem(folder, { isDirectory: true }),
          fileItem(typelessFile, { isDirectory: false }),
          fileItem(image, { isDirectory: false }),
          { kind: 'string', getAsFile: () => null },
        ],
        files: [folder, typelessFile, image],
      })
    ).toEqual({ files: [typelessFile, image], directories: [folder] });
  });
});

/** A dropped File whose backing file the OS refuses to open, as Chromium reports it. */
function lockedFile(name: string, type: string, errorName = 'NotReadableError'): File {
  const file = new File(['bytes'], name, { type });
  Object.defineProperty(file, 'slice', {
    value: () => ({
      arrayBuffer: () => Promise.reject(new DOMException('read denied', errorName)),
    }),
  });
  return file;
}

describe('partitionReadableFiles', () => {
  it('keeps readable files in order and separates the ones the OS refuses to read', async () => {
    const screenshot = new File(['png'], 'shot.png', { type: 'image/png' });
    const lockedImage = lockedFile('wecom.png', 'image/png');
    const notes = new File(['text'], 'notes.txt', { type: 'text/plain' });
    const lockedPdf = lockedFile('report.pdf', 'application/pdf');
    const removed = lockedFile('gone.jpg', 'image/jpeg', 'NotFoundError');

    expect(
      await partitionReadableFiles([screenshot, lockedImage, notes, lockedPdf, removed])
    ).toEqual({
      readable: [screenshot, notes],
      unreadable: [lockedImage, lockedPdf, removed],
    });
  });

  it('treats an empty file as readable', async () => {
    const empty = new File([], 'empty.txt', { type: 'text/plain' });
    expect(await partitionReadableFiles([empty])).toEqual({ readable: [empty], unreadable: [] });
  });

  it('does not block a file on a failure that is not about access', async () => {
    const odd = lockedFile('odd.bin', '', 'AbortError');
    expect(await partitionReadableFiles([odd])).toEqual({ readable: [odd], unreadable: [] });
  });
});

describe('selectPastedClipboardFiles', () => {
  const renderedBitmap = (name = 'image.png') => new File(['png'], name, { type: 'image/png' });

  it('keeps the text a rich-text source copied and drops the bitmap beside it', () => {
    // What a Word or PowerPoint copy looks like: the prose, plus a picture of
    // the same selection that the user never asked for.
    const bitmap = renderedBitmap();

    expect(selectPastedClipboardFiles({ text: 'Quarterly plan', files: [bitmap] })).toEqual({
      files: [],
      renderedImages: [bitmap],
    });
  });

  it('drops an unnamed bitmap too, since not every engine names one', () => {
    const bitmap = renderedBitmap('');

    expect(selectPastedClipboardFiles({ text: 'Quarterly plan', files: [bitmap] })).toEqual({
      files: [],
      renderedImages: [bitmap],
    });
  });

  it('attaches a screenshot pasted beside whitespace-only clipboard text', () => {
    const screenshot = renderedBitmap();

    expect(selectPastedClipboardFiles({ text: ' \n ', files: [screenshot] })).toEqual({
      files: [screenshot],
      renderedImages: [],
    });
  });

  it('attaches an image the user copied in the file manager, name and all', () => {
    // Finder and Explorer put the filename on the clipboard as text, so the
    // name is what separates this from a bitmap the source app rendered.
    const photo = new File(['png'], 'photo.png', { type: 'image/png' });

    expect(selectPastedClipboardFiles({ text: 'photo.png', files: [photo] })).toEqual({
      files: [photo],
      renderedImages: [],
    });
  });

  it('splits a clipboard carrying both a real file and a rendered bitmap', () => {
    const bitmap = renderedBitmap();
    const report = new File(['pdf'], 'report.pdf', { type: 'application/pdf' });

    expect(selectPastedClipboardFiles({ text: 'See attached', files: [report, bitmap] })).toEqual({
      files: [report],
      renderedImages: [bitmap],
    });
  });
});
