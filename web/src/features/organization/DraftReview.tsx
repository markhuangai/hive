export function DraftReview({
  review,
  discard,
  unavailable = false,
}: {
  review: () => void;
  discard: () => void;
  unavailable?: boolean;
}) {
  return (
    <div role="status" className="notice">
      {unavailable
        ? 'The saved item is no longer available. This draft cannot be submitted.'
        : 'Saved settings changed. Review the current settings before saving this draft.'}
      <div className="provider-actions">
        {!unavailable && (
          <button type="button" className="btn btn-sm" onClick={review}>
            Review latest settings
          </button>
        )}
        <button type="button" className="btn btn-sm" onClick={discard}>
          Discard draft
        </button>
      </div>
    </div>
  );
}
