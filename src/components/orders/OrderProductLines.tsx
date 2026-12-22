import React from 'react';
import OrderLineItems from './OrderLineItems';

interface OrderProductLinesProps {
	lineItems: any[];
	updateLineItem: (indexOrId: number | string, field: string, value: any) => void;
	removeLineItem: (indexOrId: number | string) => void;
	addLineItem: () => void;
	activeRow: number | null;
	setActiveRow: (index: number | null) => void;
	activeField: string | null;
	setActiveField: (field: string | null) => void;
	dropdownRef: React.RefObject<HTMLDivElement | null>;
	lineSearchQuery: string;
	setLineSearchQuery: (query: string) => void;
	categories: any[];
	products: any[];
	getEffectiveStock: (product: any) => number | null;
	copyToClipboard: (text: string, label: string) => void;
	setShowScanner: (show: boolean) => void;
	normalizeText: (text: string) => string;
	isMatch: (str: string, query: string) => boolean;
	showProfitPreview?: boolean;
	getEffectiveCost?: (item: any) => number;
}

export const OrderProductLines: React.FC<OrderProductLinesProps> = (props) => {
	return <OrderLineItems {...props} />;
};
