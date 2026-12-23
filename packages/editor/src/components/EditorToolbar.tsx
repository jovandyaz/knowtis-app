import { memo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { useEditorState, type Editor } from '@tiptap/react';
import {
  Ellipsis,
  Image as ImageIcon,
  Mic,
  Sparkles,
  WandSparkles,
} from 'lucide-react';
import { motion } from 'motion/react';

import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@knowtis/design-system';
import { formatShortcut } from '@knowtis/shared-util';

import {
  TOOLBAR_FOLD_WIDTHS,
  TOOLBAR_TOOLS,
  type ToolbarItemConfig,
  type ToolbarSeparatorConfig,
  type ToolbarToolConfig,
} from '../editor.config';
import { useElementWidth } from '../hooks/useElementWidth';
import { useMenuFocusReturn } from '../hooks/useMenuFocusReturn';
import {
  useRovingToolbar,
  type ToolbarItemProps,
} from '../hooks/useRovingToolbar';
import { HeadingDropdown } from './HeadingDropdown';
import { HighlightPicker } from './HighlightPicker';
import { LinkPopover } from './LinkPopover';
import { toolbarButtonClasses } from './toolbar-button.styles';

type MenuItem = ToolbarToolConfig | ToolbarSeparatorConfig;

interface EditorToolbarProps {
  editor: Editor | null;
  onVoiceNote?: (() => void) | undefined;
  onAskAI?: (() => void) | undefined;
  onAddImage?: (() => void) | undefined;
  autocompleteEnabled?: boolean;
  onToggleAutocomplete?: (() => void) | undefined;
}

const ASK_AI_CLASSES =
  'text-(--primary) hover:bg-(--primary)/10 hover:text-(--primary)';
const AUTOCOMPLETE_ON_CLASSES =
  'text-(--primary) bg-(--primary)/10 hover:bg-(--primary)/15 hover:text-(--primary)';

function isTool(item: ToolbarItemConfig): item is ToolbarToolConfig {
  return !('type' in item);
}

function isSeparator(item: ToolbarItemConfig): item is ToolbarSeparatorConfig {
  return 'type' in item && item.type === 'separator';
}

function isFolded(tool: ToolbarToolConfig, width: number | null): boolean {
  if (tool.fold === undefined) {
    return false;
  }
  return width === null || width < TOOLBAR_FOLD_WIDTHS[tool.fold];
}

function withoutDanglingSeparators<T extends ToolbarItemConfig>(
  items: readonly T[]
): T[] {
  const result: T[] = [];
  for (const item of items) {
    const previous = result[result.length - 1];
    if (isSeparator(item) && (!previous || isSeparator(previous))) {
      continue;
    }
    result.push(item);
  }
  const last = result[result.length - 1];
  if (last && isSeparator(last)) {
    result.pop();
  }
  return result;
}

/**
 * Separators stay in both lists so each side keeps the original grouping;
 * the ones left without tools around them are dropped afterwards.
 */
function splitToolbar(width: number | null) {
  const row = withoutDanglingSeparators(
    TOOLBAR_TOOLS.filter((item) => !isTool(item) || !isFolded(item, width))
  );
  const menu = withoutDanglingSeparators(
    TOOLBAR_TOOLS.filter(
      (item): item is MenuItem =>
        isSeparator(item) || (isTool(item) && isFolded(item, width))
    )
  );
  return { row, menu };
}

interface ToolbarButtonProps extends ToolbarItemProps {
  editor: Editor;
  tool: ToolbarToolConfig;
}

function ToolbarButton({ editor, tool, ...itemProps }: ToolbarButtonProps) {
  const { t: tNotes } = useTranslation('notes');
  const Icon = tool.icon;
  const label = tNotes(tool.labelKey);
  const isToggle = tool.isActive !== undefined;
  const isActive = tool.isActive?.(editor) ?? false;
  const tooltipLabel = tool.shortcut
    ? `${label} (${formatShortcut(tool.shortcut)})`
    : label;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          {...itemProps}
          type="button"
          variant="ghost"
          size="sm"
          className={toolbarButtonClasses(isActive)}
          onClick={() => tool.action(editor)}
          disabled={tool.disabled?.(editor) ?? false}
          aria-label={label}
          aria-pressed={isToggle ? isActive : undefined}
        >
          <Icon className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{tooltipLabel}</TooltipContent>
    </Tooltip>
  );
}

function ToolbarSeparator() {
  return <div className="mx-1 h-4 w-px shrink-0 bg-border" />;
}

interface AskAIButtonProps extends ToolbarItemProps {
  onAskAI: () => void;
}

function AskAIButton({ onAskAI, ...itemProps }: AskAIButtonProps) {
  const { t: tNotes } = useTranslation('notes');
  const label = tNotes('ai.menu.askAI');

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          {...itemProps}
          type="button"
          variant="ghost"
          size="sm"
          className={toolbarButtonClasses(false, ASK_AI_CLASSES)}
          onClick={onAskAI}
          aria-label={label}
        >
          <Sparkles className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

interface AutocompleteToggleProps extends ToolbarItemProps {
  enabled: boolean;
  onToggle: () => void;
}

function AutocompleteToggle({
  enabled,
  onToggle,
  ...itemProps
}: AutocompleteToggleProps) {
  const { t: tNotes } = useTranslation('notes');

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          {...itemProps}
          type="button"
          variant="ghost"
          size="sm"
          className={toolbarButtonClasses(
            false,
            enabled ? AUTOCOMPLETE_ON_CLASSES : undefined
          )}
          onClick={onToggle}
          aria-label={tNotes('editor.toolbar.autocomplete')}
          aria-pressed={enabled}
        >
          <WandSparkles className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        {tNotes(
          enabled
            ? 'editor.toolbar.autocompleteOn'
            : 'editor.toolbar.autocompleteOff'
        )}
      </TooltipContent>
    </Tooltip>
  );
}

interface ToolbarOverflowMenuProps extends ToolbarItemProps {
  editor: Editor;
  items: readonly MenuItem[];
}

function ToolbarOverflowMenu({
  editor,
  items,
  ...itemProps
}: ToolbarOverflowMenuProps) {
  const { t: tNotes } = useTranslation('notes');
  const { markSelected, onCloseAutoFocus } = useMenuFocusReturn();
  const label = tNotes('editor.toolbar.moreTools');
  const hasActiveTool = items.some(
    (item) => isTool(item) && item.isActive?.(editor)
  );

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              {...itemProps}
              type="button"
              variant="ghost"
              size="sm"
              className={toolbarButtonClasses(hasActiveTool)}
              aria-label={label}
            >
              <Ellipsis className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        side="bottom"
        align="end"
        sideOffset={8}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {items.map((item, index) => {
          if (!isTool(item)) {
            return <DropdownMenuSeparator key={`sep-${index}`} />;
          }
          const Icon = item.icon;
          const content = (
            <>
              <Icon className="h-4 w-4" />
              <span>{tNotes(item.labelKey)}</span>
              {item.shortcut && (
                <span className="ml-auto pl-4 text-xs text-muted-foreground">
                  {formatShortcut(item.shortcut)}
                </span>
              )}
            </>
          );
          const disabled = item.disabled?.(editor) ?? false;
          const onSelect = () => {
            markSelected();
            item.action(editor);
          };

          return item.isActive ? (
            <DropdownMenuCheckboxItem
              key={item.labelKey}
              checked={item.isActive(editor)}
              disabled={disabled}
              onSelect={onSelect}
            >
              {content}
            </DropdownMenuCheckboxItem>
          ) : (
            <DropdownMenuItem
              key={item.labelKey}
              className="pr-8"
              disabled={disabled}
              onSelect={onSelect}
            >
              {content}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface ToolbarBodyProps extends Omit<EditorToolbarProps, 'editor'> {
  editor: Editor;
}

function ToolbarBody({
  editor,
  onVoiceNote,
  onAskAI,
  onAddImage,
  autocompleteEnabled = true,
  onToggleAutocomplete,
}: ToolbarBodyProps) {
  const { t: tNotes } = useTranslation('notes');
  const containerRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(containerRef);
  const { row, menu } = splitToolbar(width);
  const roving = useRovingToolbar(rowRef);

  // Tiptap v3 no longer re-renders `useEditor` consumers per transaction, and
  // every button below reads `isActive`/`can()` during render, so the toolbar
  // has to subscribe to transactions itself or its state goes stale.
  useEditorState({
    editor,
    selector: ({ transactionNumber }) => transactionNumber,
  });

  return (
    <motion.div
      ref={containerRef}
      initial={{ opacity: 0, y: -10 }}
      animate={{ opacity: 1, y: 0 }}
      className={cn(
        'pointer-events-none z-10 w-full',
        'sticky top-0 mb-4',
        'max-md:fixed max-md:left-0 max-md:right-0 max-md:top-auto max-md:mb-0 max-md:px-4',
        'max-md:bottom-[calc(0.75rem+var(--app-keyboard-inset,0px))]',
        'max-md:pb-[max(0px,calc(env(safe-area-inset-bottom)-var(--app-keyboard-inset,0px)))]'
      )}
    >
      <div
        ref={rowRef}
        role="toolbar"
        aria-label={tNotes('editor.toolbar.label')}
        aria-orientation="horizontal"
        onFocus={roving.onFocus}
        onKeyDown={roving.onKeyDown}
        className={cn(
          'pointer-events-auto mx-auto flex w-fit max-w-full items-center gap-1 overflow-x-auto rounded-full border border-border bg-background p-1 shadow-sm scrollbar-none',
          'max-md:max-w-[calc(100vw-2rem)] max-md:rounded-2xl'
        )}
      >
        {(onAskAI || onToggleAutocomplete) && (
          <>
            {onAskAI && (
              <AskAIButton onAskAI={onAskAI} {...roving.itemProps('ask-ai')} />
            )}
            {onToggleAutocomplete && (
              <AutocompleteToggle
                enabled={autocompleteEnabled}
                onToggle={onToggleAutocomplete}
                {...roving.itemProps('autocomplete')}
              />
            )}
            <ToolbarSeparator />
          </>
        )}
        {row.map((item, index) => {
          if (isTool(item)) {
            return (
              <ToolbarButton
                key={item.labelKey}
                editor={editor}
                tool={item}
                {...roving.itemProps(item.labelKey)}
              />
            );
          }
          switch (item.type) {
            case 'separator':
              return <ToolbarSeparator key={`sep-${index}`} />;
            case 'heading-dropdown':
              return (
                <HeadingDropdown
                  key="heading"
                  editor={editor}
                  {...roving.itemProps(item.type)}
                />
              );
            case 'link-popover':
              return (
                <LinkPopover
                  key="link"
                  editor={editor}
                  {...roving.itemProps(item.type)}
                />
              );
            case 'highlight-picker':
              return (
                <HighlightPicker
                  key="highlight"
                  editor={editor}
                  {...roving.itemProps(item.type)}
                />
              );
            case 'image-button':
              return onAddImage ? (
                <Tooltip key="image">
                  <TooltipTrigger asChild>
                    <Button
                      {...roving.itemProps(item.type)}
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={toolbarButtonClasses(false)}
                      onClick={onAddImage}
                      aria-label={tNotes('ai.slash.image')}
                    >
                      <ImageIcon className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{tNotes('ai.slash.image')}</TooltipContent>
                </Tooltip>
              ) : null;
            default: {
              const _exhaustive: never = item;
              throw new Error(
                `Unhandled toolbar item: ${JSON.stringify(_exhaustive)}`
              );
            }
          }
        })}
        {menu.length > 0 && (
          <>
            <ToolbarSeparator />
            <ToolbarOverflowMenu
              editor={editor}
              items={menu}
              {...roving.itemProps('more-tools')}
            />
          </>
        )}
        {onVoiceNote && (
          <Button
            {...roving.itemProps('voice-note')}
            type="button"
            variant="ghost"
            size="sm"
            className="h-8 w-8 shrink-0 rounded-full p-0 text-(--primary) hover:bg-(--primary)/10 hover:text-(--primary)"
            onClick={onVoiceNote}
            aria-label={tNotes('ai.slash.voiceNote')}
          >
            <Mic className="h-4 w-4" />
          </Button>
        )}
      </div>
    </motion.div>
  );
}

export const EditorToolbar = memo(function EditorToolbar({
  editor,
  ...props
}: EditorToolbarProps) {
  if (!editor) {
    return null;
  }
  return <ToolbarBody editor={editor} {...props} />;
});
