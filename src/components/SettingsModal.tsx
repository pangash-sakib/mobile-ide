import { Eye, EyeOff, LogOut, UserCheck } from 'lucide-react';
import type { FormEvent } from 'react';
import { useState } from 'react';
import { fetchAuthenticatedUser } from '../lib/github.ts';
import type { GitHubConnection } from '../types.ts';
import { Modal } from './Modal.tsx';

interface SettingsModalProps {
  connection: GitHubConnection | null;
  onClose: () => void;
  onConnect: (connection: GitHubConnection) => Promise<void>;
  onDisconnect: () => Promise<void>;
}

export function SettingsModal({
  connection,
  onClose,
  onConnect,
  onDisconnect,
}: SettingsModalProps) {
  const [tokenInput, setTokenInput] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) {
      setError('Enter a GitHub fine-grained personal access token.');
      return;
    }

    setError(null);
    setIsConnecting(true);

    try {
      const user = await fetchAuthenticatedUser(trimmed);
      await onConnect({
        token: trimmed,
        username: user.login,
        connectedAt: Date.now(),
      });
      setTokenInput('');
      setShowToken(false);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Could not connect to GitHub.';
      setError(message);
    } finally {
      setIsConnecting(false);
    }
  };

  const handleDisconnectClick = async () => {
    setError(null);
    setIsDisconnecting(true);
    try {
      await onDisconnect();
    } catch {
      setError('Could not remove the saved token from browser storage.');
    } finally {
      setIsDisconnecting(false);
    }
  };

  return (
    <Modal title="GitHub settings" onClose={onClose}>
      {connection ? (
        <div className="space-y-4">
          <div className="flex items-start gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5 dark:border-[#2b323b] dark:bg-[#0e1116]">
            <UserCheck className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-semibold text-slate-900 dark:text-[#e6edf3]">
                Connected as{' '}
                <span className="font-code break-all">@{connection.username}</span>
              </p>
              <p className="text-xs text-slate-500 dark:text-[#8b949e]">
                Token is stored only in this browser and is never included in code or ZIP exports.
              </p>
            </div>
          </div>

          <p className="text-xs leading-relaxed text-slate-500 dark:text-[#8b949e]">
            Disconnecting removes the token from this browser. Your saved project files will stay untouched.
          </p>

          {error && (
            <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
              {error}
            </p>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={handleDisconnectClick}
              disabled={isDisconnecting}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900/70 dark:text-red-300 dark:hover:bg-red-950/50 whitespace-nowrap"
            >
              <LogOut className="h-4 w-4 shrink-0" />
              {isDisconnecting ? 'Disconnecting...' : 'Disconnect'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
            >
              Close
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="github-token-input"
              className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
            >
              Fine-grained personal access token
            </label>
            <div className="relative flex items-center">
              <input
                id="github-token-input"
                type={showToken ? 'text' : 'password'}
                value={tokenInput}
                onChange={(e) => {
                  setTokenInput(e.target.value);
                  setError(null);
                }}
                placeholder="github_pat_..."
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-code w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-3 pr-12 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3] dark:placeholder:text-[#6b7684]"
              />
              <button
                type="button"
                onClick={() => setShowToken((prev) => !prev)}
                className="absolute right-0.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-500 transition-colors hover:text-slate-900 dark:text-[#8b949e] dark:hover:text-[#e6edf3]"
                aria-label={showToken ? 'Hide token' : 'Show token'}
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-[#8b949e]">
              Stored only in this browser. Never saved in project files, logs, or ZIP exports. Only grant the repositories you need (Contents: Read and write, Metadata: Read-only).
            </p>
            {error && (
              <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
                {error}
              </p>
            )}
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isConnecting}
              className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
            >
              {isConnecting ? 'Connecting...' : 'Connect'}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
