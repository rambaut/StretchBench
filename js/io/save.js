// Saving a file from the page.

/**
 * Ask where to save a file. In browsers that can show a save dialog this must be called
 * straight from a click, before any long work; elsewhere the file goes to the downloads
 * folder. Resolves with { name, write(blob) }, or null if the user cancelled.
 *
 * `type` is { description, mime, extension }.
 */
export async function chooseSaveTarget(suggestedName, { description, mime, extension }) {
  if (typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName,
        types: [{ description, accept: { [mime]: [`.${extension}`] } }],
      });
      return {
        name: handle.name,
        async write(blob) {
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
        },
      };
    } catch (error) {
      if (error.name === 'AbortError') return null;
      // The dialog is not allowed here (in a frame, for instance): download instead.
    }
  }
  return {
    name: suggestedName,
    async write(blob) {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = suggestedName;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    },
  };
}
