import { Button } from '@lale/ui';

/** Inline banner for a condition the user has to act on. Square, hairline. */
export function Callout({
  tone,
  title,
  body,
  action,
}: {
  tone: 'warn' | 'bad';
  title: string;
  body: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="callout" data-tone={tone}>
      <div className="callout-body">
        <span className="callout-title">{title}</span>
        <p className="lale-muted">{body}</p>
      </div>
      {action && (
        <Button onClick={action.onClick}>{action.label}</Button>
      )}
    </div>
  );
}
