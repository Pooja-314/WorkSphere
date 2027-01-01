import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';
import { clearToasts } from '@/lib/toast';

// jsdom has <dialog> but not its methods
HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
  this.removeAttribute('open');
};
// jsdom hides [popover] elements but cannot show them
HTMLElement.prototype.showPopover ??= function showPopover(this: HTMLElement) {
  this.removeAttribute('popover');
};
// jsdom has no layout, so nothing is ever under the pointer
Document.prototype.elementsFromPoint ??= () => [];

afterEach(() => {
  cleanup();
  clearToasts();
});
