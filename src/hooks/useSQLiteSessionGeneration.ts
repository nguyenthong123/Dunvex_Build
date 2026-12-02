import { useEffect, useState } from 'react';
import {
  getSQLiteSessionGeneration,
  onSQLiteAuthStateChanged,
} from '../services/sqliteSession';

export function useSQLiteSessionGeneration(): number {
  const [generation, setGeneration] = useState(getSQLiteSessionGeneration);

  useEffect(() => {
    const unsubscribe = onSQLiteAuthStateChanged(() => {
      setGeneration(getSQLiteSessionGeneration());
    });
    return () => {
      unsubscribe();
    };
  }, []);

  return generation;
}
