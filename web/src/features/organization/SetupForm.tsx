import { useEffect, useRef, type SubmitEvent } from 'react';
import type { SetupField, SetupInput, StorageFailure } from '../../workspace/store';

interface SetupFormProps {
  fieldErrors: readonly SetupField[];
  failure: StorageFailure | null;
  saving: boolean;
  onSubmit: (input: SetupInput) => void;
}

const FIELD_ERRORS: Readonly<Record<SetupField, string>> = {
  companyName: 'Enter a company name.',
  rootManagerName: 'Enter the root manager’s name.',
};

function textValue(value: FormDataEntryValue | null): string {
  return typeof value === 'string' ? value : '';
}

export function SetupForm({ fieldErrors, failure, saving, onSubmit }: SetupFormProps) {
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const [firstInvalid] = fieldErrors;
    if (firstInvalid !== undefined) {
      formRef.current?.querySelector<HTMLInputElement>(`[name="${firstInvalid}"]`)?.focus();
    }
  }, [fieldErrors]);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onSubmit({
      companyName: textValue(data.get('companyName')),
      rootManagerName: textValue(data.get('rootManagerName')),
    });
  }

  return (
    <section className="setup" aria-labelledby="setup-title">
      <h1 id="setup-title">Set up your company</h1>
      <p className="lede">
        Name your company and the manager at the top of it. Hive opens that manager’s board next.
      </p>
      <form ref={formRef} className="setup-form" noValidate onSubmit={handleSubmit}>
        <SetupFieldInput
          name="companyName"
          label="Company name"
          autoComplete="organization"
          error={fieldErrors.includes('companyName') ? FIELD_ERRORS.companyName : null}
        />
        <SetupFieldInput
          name="rootManagerName"
          label="Root manager name"
          autoComplete="off"
          error={fieldErrors.includes('rootManagerName') ? FIELD_ERRORS.rootManagerName : null}
        />
        {failure && (
          <div className="failure" role="alert">
            Hive couldn’t save your company because browser storage reported{' '}
            <code>{failure.errorType}</code>. Reload the page and try again. If it keeps failing,
            check that this site is allowed to store data.
          </div>
        )}
        <button className="primary" type="submit" disabled={saving}>
          {saving ? 'Creating company…' : 'Create company'}
        </button>
      </form>
    </section>
  );
}

interface SetupFieldInputProps {
  name: SetupField;
  label: string;
  autoComplete: string;
  error: string | null;
}

function SetupFieldInput({ name, label, autoComplete, error }: SetupFieldInputProps) {
  const inputId = `setup-${name}`;
  const errorId = `${inputId}-error`;
  return (
    <div className="field">
      <label htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        name={name}
        type="text"
        required
        autoComplete={autoComplete}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
      />
      {error && (
        <p className="field-error" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}
