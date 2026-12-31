// R2-18 — Registers `ConfirmDialog.svelte` with `lib/use-confirm.ts` from the
// `components/` layer so `lib/` never imports `.svelte` components upward.
import ConfirmDialog from './ConfirmDialog.svelte';
import * as useConfirmModule from '../lib/use-confirm';

if (
  'registerConfirmDialogMounter' in useConfirmModule &&
  typeof useConfirmModule.registerConfirmDialogMounter === 'function'
) {
  useConfirmModule.registerConfirmDialogMounter((target, props) =>
    useConfirmModule.mountConfirmDialogComponent(ConfirmDialog as never, target, props)
  );
}
