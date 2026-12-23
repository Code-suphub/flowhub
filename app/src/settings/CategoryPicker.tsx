import { useMemo } from 'react';
import { CheckIcon, ChevronDownIcon, FolderIcon } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu';
import { cn } from '../lib/utils';
import type { WebNode } from './model';

interface CategoryBranch {
  id: string;
  title: string;
  path: string;
  children: CategoryBranch[];
}

/** 递归构建可供选择的多级分类树，自动排除指定节点及其子孙。 */
function buildCategoryTree(
  nodes: WebNode[],
  blocked: Set<string> | undefined,
  ancestors: string[] = [],
): CategoryBranch[] {
  const result: CategoryBranch[] = [];
  for (const node of nodes) {
    if (blocked?.has(node.id)) continue;
    const isDirectory = !node.url || Boolean(node.children?.length);
    if (!isDirectory) continue;
    const title = node.title || node.id;
    const nextAncestors = [...ancestors, title];
    result.push({
      id: node.id,
      title,
      path: nextAncestors.join(' / '),
      children: buildCategoryTree(node.children || [], blocked, nextAncestors),
    });
  }
  return result;
}

/** 收集某路径下是否存在当前选中节点，用于高亮祖先级联项。 */
function containsSelected(branch: CategoryBranch, selectedId: string): boolean {
  if (!selectedId) return false;
  if (branch.id === selectedId) return true;
  return branch.children.some(child => containsSelected(child, selectedId));
}

function CategoryItems({
  branches,
  selectedId,
  onSelect,
}: {
  branches: CategoryBranch[];
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  return <>
    {branches.map(branch => {
      const exact = branch.id === selectedId;
      const active = exact || containsSelected(branch, selectedId);
      if (!branch.children.length) {
        return <DropdownMenuItem
          key={branch.id}
          onClick={() => onSelect(`node:${branch.id}`)}
          className={cn(exact && 'font-semibold')}
        >
          <FolderIcon className="size-3.5 opacity-70" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{branch.title}</span>
          {exact ? <CheckIcon className="ml-auto size-3.5" aria-hidden="true" /> : null}
        </DropdownMenuItem>;
      }
      return <DropdownMenuSub key={branch.id}>
        <DropdownMenuSubTrigger className={cn(active && 'font-semibold')}>
          <FolderIcon className="size-3.5 opacity-70" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{branch.title}</span>
          {exact ? <CheckIcon className="size-3.5 opacity-80" aria-hidden="true" /> : null}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-[168px] max-w-[300px]">
          <DropdownMenuItem
            onClick={() => onSelect(`node:${branch.id}`)}
            className={cn(exact && 'font-semibold')}
          >
            <span className="min-w-0 flex-1 truncate">选为「{branch.title}」</span>
            {exact ? <CheckIcon className="ml-auto size-3.5" aria-hidden="true" /> : null}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <CategoryItems branches={branch.children} selectedId={selectedId} onSelect={onSelect} />
        </DropdownMenuSubContent>
      </DropdownMenuSub>;
    })}
  </>;
}

/** 网页目录级联多级分类选择器。 */
export function CategoryPicker({
  nodes,
  value,
  blocked,
  disabled,
  label,
  onChange,
}: {
  nodes: WebNode[];
  value: string;
  blocked?: Set<string>;
  disabled?: boolean;
  label: string;
  onChange: (value: string) => void;
}) {
  const selectedId = value.startsWith('node:') ? value.slice(5) : '';
  const tree = useMemo(() => buildCategoryTree(nodes, blocked), [nodes, blocked]);
  const currentLabel = useMemo(() => {
    if (!selectedId) return '根目录';
    const findPath = (items: CategoryBranch[]): string | null => {
      for (const item of items) {
        if (item.id === selectedId) return item.path;
        const found = findPath(item.children);
        if (found) return found;
      }
      return null;
    };
    return findPath(tree) || '根目录';
  }, [selectedId, tree]);

  return <DropdownMenu>
    <DropdownMenuTrigger
      type="button"
      data-slot="select-trigger"
      aria-label={label}
      disabled={disabled}
      title={currentLabel}
      className={cn(
        'flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none disabled:cursor-not-allowed disabled:opacity-50',
      )}
    >
      <span className="min-w-0 flex-1 truncate text-left">{currentLabel}</span>
      <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuContent className="min-w-[200px] max-w-[320px]">
      <DropdownMenuItem
        onClick={() => onChange('root')}
        className={cn(!selectedId && 'font-semibold')}
      >
        <span className="min-w-0 flex-1 truncate">根目录</span>
        {!selectedId ? <CheckIcon className="ml-auto size-3.5" aria-hidden="true" /> : null}
      </DropdownMenuItem>
      {tree.length ? <DropdownMenuSeparator /> : null}
      <CategoryItems branches={tree} selectedId={selectedId} onSelect={onChange} />
    </DropdownMenuContent>
  </DropdownMenu>;
}
