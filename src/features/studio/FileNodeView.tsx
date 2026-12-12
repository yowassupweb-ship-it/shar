import { memo } from 'react';
import { useNavigate } from 'react-router';
import { ArrowUpRight } from 'lucide-react';
import { FileGlyph, kindOf } from '@/features/files';
import { links } from '@/shared/navigation/routes';
import { NodeFrame, type CommonNodeProps } from './CanvasNodes';
import type { FileBoardNode } from './board';

export default memo(function FileNodeView({ node, selected, actions }: CommonNodeProps & { node: FileBoardNode }) {
  const navigate = useNavigate();
  const kind = kindOf(node.name, node.fileType, node.mime);
  return (
    <NodeFrame node={node} title={node.name} icon={<FileGlyph name={node.name} kind={kind} size="xs" />} selected={selected} actions={actions}>
      <div className="nst-node-body">
        <button type="button" className="nst-linkcard" onClick={() => navigate(links.file(node.fileId))} title="Открыть файл в «Файлах»">
          <FileGlyph name={node.name} kind={kind} size="lg" />
          <span><b>{kind.toUpperCase()}</b><small>открыть файл</small></span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>
      </div>
    </NodeFrame>
  );
});
