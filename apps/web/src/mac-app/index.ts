/*
 * macOS-style app kit. One import for an app:
 *   import {MacWindow,MacSourceList,MacGroup,MacToggleRow,...} from './mac-app/index.ts';
 * Window structure: MacWindow (toolbar · sidebar · content · inspector) with useMacHistory() for ‹ ›; MacSourceList in the sidebar;
 * toolbar items MacSegmented, MacSearchField, MacIconButton, MacButton. Content: MacGroup with MacRow / MacToggleRow / MacPopupRow /
 * MacLinkRow / MacValueRow / MacGroupItem, MacTabs with MacTabPanel (the views of one pane), MacTable, MacEmptyState, MacAppIcon,
 * MacHighlight. Styles: mac-app.css (imported by window.tsx).
 */
import './mac-app.css';
export {MacWindow,MacHistoryButtons,useMacHistory,type MacNavigation,type MacWindowProps} from './window.tsx';
export {MacSourceList,type MacSourceGroup,type MacSourceItem} from './sidebar.tsx';
export {MacGroup,MacGroupItem,MacRow,MacValueRow,MacToggleRow,MacPopupRow,MacLinkRow} from './group.tsx';
export {MacTable,type MacColumn,type MacTableSort} from './table.tsx';
export {MacTabPanel,MacTabs,macTabId,macTabKeyTarget,macTabPanelId,type MacTabItem} from './tabs.tsx';
export {MacAppIcon,MacButton,MacEmptyState,MacHighlight,MacIconButton,MacPopup,MacSearchField,MacSegmented,MacToggle,type MacButtonRole,type MacTone} from './controls.tsx';
